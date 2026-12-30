#!/bin/sh
# Durable state bridge for the agent harnesses.
#
# Active state always lives on the container's POSIX filesystem. The mounted
# bucket only receives short-lived, closed writes made by rsync (ordinary file
# trees) or SQLite's online backup API (live databases). This is intentional:
# hf-mount's streaming writer holds an open file in memory until close, while
# copying a database and its WAL independently can produce a torn backup.
#
# Restore speed. The bucket costs ~27 ms per file, read or stat, so a restore is
# bound by file COUNT, not bytes — and one sequential rsync per harness kept a
# Space silent for 25 minutes at boot. Three things keep it short: what is not
# worth restoring is excluded (and pruned from the bucket once); the adapters
# restore concurrently; and the big trees are split by subdirectory into a
# bounded pool of rsyncs, each applying exactly the filters a single rsync
# would. The restore reports progress on stdout as it goes.

set -u

MODE="${1:-}"
case "$MODE" in
  restore|checkpoint|checkpoint-final|prune|stop-prune|migrate-antigravity|_part|_adapter) ;;
  *) echo "usage: $0 restore|checkpoint|checkpoint-final|prune|stop-prune|migrate-antigravity <dir>" >&2; exit 2 ;;
esac
SELF="$0"
START=$(date +%s)

: "${DATA_DIR:?DATA_DIR is required}"
: "${AM_LOCAL:?AM_LOCAL is required}"

CODEX_HOME="${CODEX_HOME:-$AM_LOCAL/codex-home}"
CODEX_DURABLE="${CODEX_DURABLE:-$DATA_DIR/state/codex}"
CLAUDE_CONFIG_DIR="${CLAUDE_CONFIG_DIR:-$AM_LOCAL/agent-state/claude}"
CLAUDE_DURABLE="${CLAUDE_DURABLE:-$DATA_DIR/state/claude}"
OPENCLAW_STATE_DIR="${OPENCLAW_STATE_DIR:-$AM_LOCAL/oc-home/.openclaw}"
OPENCLAW_DURABLE="${OPENCLAW_DURABLE:-$DATA_DIR/state/openclaw-backup}"
PI_CODING_AGENT_DIR="${PI_CODING_AGENT_DIR:-$AM_LOCAL/pi-agent}"
PI_DURABLE="${PI_DURABLE:-$DATA_DIR/state/pi}"
OPENCODE_LIVE="${OPENCODE_LIVE:-$AM_LOCAL/opencode-share}"
OPENCODE_DURABLE="${OPENCODE_DURABLE:-$DATA_DIR/state/opencode}"
HERMES_LIVE="${HERMES_LIVE:-$AM_LOCAL/hermes}"
HERMES_DURABLE="${HERMES_DURABLE:-$DATA_DIR/state/hermes}"
# fx keeps its coordination files beside the transcripts it must never lose.
# session.lock / commit.lock / subagent/*.lock name a live process, so a
# restored one is a lock nobody holds; index.pending is a half-written index fx
# rebuilds. Everything else under ~/.fx — auth, settings.json, mcp.json,
# memories.json, sessions/*/events.jsonl — has to come back after a restart.
# Both directions carry the excludes, so an older durable tree written before
# they existed cannot hand a stale lock back on restore.
FX_LIVE="${FX_LIVE:-$AM_LOCAL/fx-home}"
FX_DURABLE="${FX_DURABLE:-$DATA_DIR/state/fx}"
# Antigravity CLI keeps everything under ~/.gemini/{antigravity-cli,config},
# which entrypoint.sh links into this one local tree. Every conversation is its
# own SQLite database in WAL mode, so a plain copy can miss committed rows still
# in the WAL: databases are checkpointed with `.backup` (checkpoint_antigravity)
# and never carry a -wal/-shm. Locks, logs, crash dumps, the updater's state and
# the encoder binary it unpacks into bin/ are regenerated and stay local.
ANTIGRAVITY_LIVE="${ANTIGRAVITY_LIVE:-$AM_LOCAL/antigravity-home}"
ANTIGRAVITY_DURABLE="${ANTIGRAVITY_DURABLE:-$DATA_DIR/state/antigravity}"
# Ordinary user dotfiles and skills in live $HOME ($AM_LOCAL/home) restore from
# and checkpoint to $AM_DURABLE_HOME ($DATA_DIR/home) when AM_DURABLE_HOME is
# set and distinct from HOME. Leaving AM_DURABLE_HOME unset keeps the adapter
# inactive so isolated harness tests never touch the caller's HOME.
HOME_LIVE="${AM_LIVE_HOME:-${HOME:-}}"
HOME_DURABLE="${AM_DURABLE_HOME:-}"
HOME_ENABLED=0
# -ef: one directory under two spellings (a trailing slash, a symlink) is not
# two trees either, and the prune deletes under $HOME_DURABLE.
if [ -n "$HOME_DURABLE" ] && [ -n "$HOME_LIVE" ] && [ "$HOME_DURABLE" != "$HOME_LIVE" ] \
  && ! [ "$HOME_DURABLE" -ef "$HOME_LIVE" ]; then
  HOME_ENABLED=1
fi
# The trees under $HOME the home adapter leaves alone: directories, as paths
# relative to $HOME, one per word, without spaces or wildcards. A file of such
# a name is an ordinary file. This is the ONE list. The rsync filters of both
# directions, the changed-file listing, the API mirror's download filters and
# the prune are all built from it (rsync_adapter, find_tree, mirror_filters,
# the prune), so they cannot drift apart.
#
#   HOME_MANAGED      a harness's own state, saved by its own adapter through
#                     the link entrypoint.sh puts there, and the legacy trees
#                     the migrations kept as rollback copies.
#   HOME_CACHES       package caches, left out since the adapter exists. What
#                     $HOME_DURABLE holds of them was written while HOME itself
#                     was the bucket (Hub downloads, and the login tokens
#                     entrypoint.sh still carries over): the operator's to
#                     delete, not the prune's.
#   HOME_REGENERABLE  what a tool downloads or generates. It is not state: the
#                     tool, or its installer, makes it again. And it does not
#                     work after a restart: programs come back without their
#                     exec bit, and the adapter copies no symlinks.
#                       .elan/bin .elan/tmp .elan/toolchains
#                                      Lean: elan itself, its downloads and the
#                                      toolchains; settings.toml beside them is
#                                      config and is saved
#                       .bun/install   Bun's package cache and global installs
#                       .config/google-chrome-for-testing{,-headless}
#                                      the profiles of the Chrome that browser
#                                      automation starts: crash reports, and
#                                      one scoped_dir* per headless run
#                       .config/opencode/node_modules
#                                      what opencode installs for its plugins;
#                                      opencode.json and package.json beside it
#                                      are config and are saved
#                     The adapter used to checkpoint these. On 2026-12-30 they
#                     were 28,281 of the 29,924 files it saved (4.4 of 5.1 GB):
#                     one pass over them held the checkpoint lock for ten
#                     minutes, and no harness was saved meanwhile. The prune
#                     deletes them from $HOME_DURABLE.
#
# Only a tree that can be downloaded or generated again belongs here. A user's
# dotfiles, tokens and skills (~/.config/<tool>/…, ~/.agents/skills) are what
# the adapter is for.
HOME_MANAGED='.gemini .openclaw .openclaw.pre-symlink .local/share/opencode .hermes .fx'
HOME_CACHES='.cache .npm .local/share/uv'
HOME_REGENERABLE='.elan/bin .elan/tmp .elan/toolchains .bun/install .config/google-chrome-for-testing .config/google-chrome-for-testing-headless .config/opencode/node_modules'
HOME_EXCLUDED="$HOME_MANAGED $HOME_CACHES $HOME_REGENERABLE"

# rsyncs one big tree may run at once when it is copied from the local API
# mirror. Claude and Codex each get a pool, the five small adapters one rsync
# each: at most 2×JOBS+5 concurrent at boot. Reads straight from $DATA_DIR are
# never split, and run one at a time across all adapters (restore_adapter).
JOBS="${AGENT_STATE_JOBS:-8}"
HEARTBEAT="${AGENT_STATE_HEARTBEAT:-30}"
# Claude writes a `.claude.json.backup.<ms>` on every config save and keeps the
# last five itself. Checkpoints never delete, so the bucket kept every one ever
# made (2,065, 250 MB, measured). Only the newest few come back.
KEEP_CLAUDE_BACKUPS="${AGENT_STATE_KEEP_CLAUDE_BACKUPS:-5}"
# The most junk files one prune removes; the rest goes on the next boot.
PRUNE_MAX="${AGENT_STATE_PRUNE_MAX:-50000}"
# The whole restore, start to finish, waiting for locks included, must end
# within this many seconds; see bounded.
BUDGET="${AGENT_STATE_BUDGET:-1200}"
# Seconds past the budget before the watchdog stops whatever is still running.
WATCHDOG_GRACE="${AGENT_STATE_WATCHDOG_GRACE:-15}"
# Diagnostic: `restore` with this set only lists what the tree rsyncs would
# copy (`rsync -n`) and writes nothing — no stamps, no databases.
DRY_RUN="${AGENT_STATE_DRY_RUN:-}"

LOCK="$AM_LOCAL/agent-state-checkpoint.lock"
mkdir -p "$AM_LOCAL"
if [ "$MODE" = stop-prune ]; then
  # The entrypoint, at shutdown: stop a running prune's whole process group
  # (it was started under setsid) and return once it is gone, so the final
  # checkpoint neither races it nor waits on it.
  _pf="$AM_LOCAL/agent-state-prune.pgid"
  _g=$(cat "$_pf" 2>/dev/null) || exit 0
  [ -n "$_g" ] || exit 0
  kill -TERM "-$_g" 2>/dev/null || { rm -f "$_pf"; exit 0; }
  _i=0
  while kill -0 "-$_g" 2>/dev/null && [ "$_i" -lt 50 ]; do sleep 0.1; _i=$((_i + 1)); done
  kill -KILL "-$_g" 2>/dev/null
  rm -f "$_pf"
  echo "agent-state: stopped the junk prune for shutdown"
  exit 0
elif [ "$MODE" = _part ] || [ "$MODE" = _adapter ]; then
  # Part of a parallel restore, started by the restore holding the lock.
  :
elif [ "$MODE" = prune ]; then
  # One prune at a time. It also takes the CHECKPOINT lock, a batch at a time
  # (see the prune below): a checkpoint that published a new Claude backup
  # between the prune listing the backups and deleting them would otherwise
  # lose it.
  exec 8>"$AM_LOCAL/agent-state-prune.lock"
  flock -n 8 || exit 0
  exec 9>"$LOCK"
else
  exec 9>"$LOCK"
  if [ "$MODE" = restore ]; then
    # A dev-mode restart may overlap the previous app's final checkpoint. Never
    # restore an older durable view while that checkpoint is still being made —
    # but never wait past the restore's budget for it either.
    flock -w "$BUDGET" 9 || {
      echo "agent-state: restore: out of time — a checkpoint still held the lock after ${BUDGET}s (AGENT_STATE_BUDGET)" >&2
      exit 1
    }
  elif [ "$MODE" = checkpoint-final ] || [ "$MODE" = migrate-antigravity ]; then
    # The migration must run: the entrypoint moves the legacy tree aside after it.
    flock 9
  else
    # Timer and shutdown checkpoints can race; the one already holding the lock
    # is sufficient, and a later timer/shutdown will catch subsequent writes.
    flock -n 9 || exit 0
  fi
fi

log() { echo "${AGENT_STATE_LOG_PREFIX:-}agent-state: $*"; }
now() { date +%s; }

# ---------- the durable log and the per-adapter status ----------
#
# On 2026-11-06 the Claude checkpoint started failing on every pass and went on
# failing for a week; nobody saw it, because the only trace was a WARN line on
# the container's stdout, which a restart throws away — and the restart then
# brought back a week-old tree. So a failure is now also written down twice:
#
#   - $DATA_DIR/state/agent-state.log: which adapter, rsync's exit code, its
#     last stderr lines, the paths that failed. It survives a restart. The
#     bucket mount cannot append (see the top of this file), so the log is kept
#     on local disk and the whole file is copied over, closed, at the end of a
#     pass that wrote to it — under `timeout`, so a hung mount costs a pass a
#     few seconds and never a checkpoint. A copy that failed is tried again by
#     the next pass. At AGENT_STATE_LOG_MAX bytes it rotates to `.1`.
#   - $AM_LOCAL/agent-state-status/<adapter>: last success, consecutive failed
#     passes, the reason — `key=value` lines on local disk, which the server
#     reads for /api/info (server/src/checkpoint-health.js) and the UI warns
#     from. `_pass` there is the time the last pass ended: a pass that hangs
#     updates nothing else.
STATUS_DIR="$AM_LOCAL/agent-state-status"
LOG_LOCAL="$AM_LOCAL/agent-state.log"
LOG_DURABLE="${AGENT_STATE_LOG:-$DATA_DIR/state/agent-state.log}"
LOG_MAX="${AGENT_STATE_LOG_MAX:-1048576}"
# A failure that repeats unchanged is logged on its first pass and then once
# every this many passes (5 minutes at the default 15 s interval).
LOG_EVERY="${AGENT_STATE_LOG_EVERY:-20}"
# One checkpoint rsync may run this long (seconds; 0 = no limit). A copy stuck
# on a hung mount would otherwise hold the lock, and every adapter after it,
# for good. An rsync stopped here has renamed nothing into place and the next
# one starts its files from zero (rsync 3.2.7 does not pick up what is left in
# .~tmp~), which is why no rsync is given much to do: see BATCH_FILES.
STEP_TIMEOUT=""
case "$MODE" in checkpoint|checkpoint-final) STEP_TIMEOUT="${AGENT_STATE_CHECKPOINT_TIMEOUT:-1800}" ;; esac
[ "$STEP_TIMEOUT" = 0 ] && STEP_TIMEOUT=""
guard() { if [ -n "$STEP_TIMEOUT" ]; then timeout -k 5 "$STEP_TIMEOUT" "$@"; else "$@"; fi; }
# The changed files go to rsync in batches of at most this many paths and this
# many bytes (a larger file is a batch of its own). Each batch is renamed into
# place when its rsync ends, so a big checkpoint — a first one over a full
# tree — becomes durable batch by batch and no rsync comes near the time limit.
BATCH_FILES="${AGENT_STATE_BATCH_FILES:-500}"
BATCH_BYTES="${AGENT_STATE_BATCH_BYTES:-268435456}"
# After a batch failed, at most this many further rsyncs, and this many
# seconds, are spent in one pass finding which paths it was.
RETRY_MAX="${AGENT_STATE_RETRY_MAX:-24}"
RETRY_SECONDS="${AGENT_STATE_RETRY_SECONDS:-120}"
# After a path that fails on its own ran into the time limit, the failing
# paths are next tried this many seconds later, not on every pass: each try
# holds the checkpoint lock for the whole limit.
RETRY_SLOW_SECONDS="${AGENT_STATE_RETRY_SLOW_SECONDS:-3600}"

iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo "$1"; }
# One line, no control characters, bounded: what goes into a status value.
clean() { printf '%s' "$1" | tr '\n\r\t' '   ' | tr -d '\000-\037' | cut -c1-"${2:-400}"; }

# The local log starts from the durable one, so the file stays one history
# across restarts. When that cannot be read in time, the durable log is moved
# to `.1` before the first copy over it rather than overwritten.
log_seed() {
  [ -e "$LOG_LOCAL" ] && return 0
  if timeout -k 2 10 cp "$LOG_DURABLE" "$LOG_LOCAL.seed" 2>/dev/null && mv "$LOG_LOCAL.seed" "$LOG_LOCAL"; then return 0; fi
  rm -f "$LOG_LOCAL.seed"
  timeout -k 2 5 test ! -e "$LOG_DURABLE" 2>/dev/null || : > "$LOG_LOCAL.unseeded"
  : > "$LOG_LOCAL"
}
# durable_log TEXT: to stderr, and into the log that survives a restart.
durable_log() {
  echo "${AGENT_STATE_LOG_PREFIX:-}agent-state: $*" >&2
  log_seed 2>/dev/null
  printf '%s %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$MODE" "$(clean "$*" 4000)" >> "$LOG_LOCAL" 2>/dev/null
  if [ "$(stat -c %s "$LOG_LOCAL" 2>/dev/null || echo 0)" -gt "$LOG_MAX" ]; then
    mv -f "$LOG_LOCAL" "$LOG_LOCAL.1" 2>/dev/null && : > "$LOG_LOCAL.rotated"
    : > "$LOG_LOCAL"
  fi
  : > "$LOG_LOCAL.dirty"
}
# Copy the log to $DATA_DIR if it changed. Never fails and never waits long:
# -k, because a process stuck in a hung mount can ignore TERM, and this runs
# while the checkpoint lock is held.
publish_log() {
  [ -e "$LOG_LOCAL.dirty" ] || return 0
  timeout -k 2 10 mkdir -p "$(dirname "$LOG_DURABLE")" 2>/dev/null
  if [ -e "$LOG_LOCAL.unseeded" ]; then
    timeout -k 2 10 mv -f "$LOG_DURABLE" "$LOG_DURABLE.1" 2>/dev/null
    rm -f "$LOG_LOCAL.unseeded" "$LOG_LOCAL.rotated"
  fi
  if [ -e "$LOG_LOCAL.rotated" ]; then
    timeout -k 5 20 rsync -a "$LOG_LOCAL.1" "$LOG_DURABLE.1" 2>/dev/null || return 0
    rm -f "$LOG_LOCAL.rotated"
  fi
  timeout -k 5 20 rsync -a "$LOG_LOCAL" "$LOG_DURABLE" 2>/dev/null && rm -f "$LOG_LOCAL.dirty"
  return 0
}

status_get() { sed -n "s/^$2=//p" "$STATUS_DIR/$1" 2>/dev/null | head -n 1; }
# status_put NAME: the `key=value` lines on stdin, in place by rename.
status_put() {
  mkdir -p "$STATUS_DIR" && cat > "$STATUS_DIR/.$1.$$" && mv -f "$STATUS_DIR/.$1.$$" "$STATUS_DIR/$1"
}
pass_done() { printf 'finished=%s\nmode=%s\nfailures=%s\n' "$(now)" "$MODE" "${1:-0}" | status_put _pass; }

# What the adapter that just failed has to say for itself; set by the
# checkpoint functions, read by record_fail.
# FAIL_PENDING counts the paths that failed when tried on their own (the ones
# FAIL_PATHS names); FAIL_UNTESTED those a failed pass did not get to.
FAIL_RC="" FAIL_REASON="" FAIL_STDERR="" FAIL_PATHS="" FAIL_PENDING=0 FAIL_UNTESTED=0 FAIL_COPIED=0
record_ok() {
  _was=$(status_get "$1" failures)
  if [ "${_was:-0}" -gt 0 ]; then
    durable_log "$1: checkpoint recovered after ${_was} failed pass(es), failing since $(iso "$(status_get "$1" failing_since)")"
  fi
  _t=$(now)
  printf 'adapter=%s\nlast_attempt=%s\nlast_success=%s\nfailures=0\n' "$1" "$_t" "$_t" | status_put "$1"
}
record_fail() {
  _n=$(( $(status_get "$1" failures) + 1 ))
  _since=$(status_get "$1" failing_since); [ -n "$_since" ] || _since=$(now)
  # Not the path count: in an outage it grows every pass, and each pass would
  # be a new line.
  _sig=$(clean "$FAIL_RC|$FAIL_PATHS|$FAIL_REASON")
  _old=$(status_get "$1" sig)
  {
    printf 'adapter=%s\nlast_attempt=%s\nlast_success=%s\nfailures=%s\nfailing_since=%s\n' \
      "$1" "$(now)" "$(status_get "$1" last_success)" "$_n" "$_since"
    printf 'rc=%s\npending=%s\nuntested=%s\ncopied=%s\nreason=%s\npaths=%s\nsig=%s\n' \
      "$FAIL_RC" "$FAIL_PENDING" "$FAIL_UNTESTED" "$FAIL_COPIED" "$(clean "$FAIL_REASON")" "$(clean "$FAIL_PATHS" 1000)" "$_sig"
  } | status_put "$1"
  if [ "$_n" -eq 1 ] || [ "$_sig" != "$_old" ] || [ $((_n % LOG_EVERY)) -eq 0 ]; then
    durable_log "$1: checkpoint FAILED, pass $_n in a row (failing since $(iso "$_since")): ${FAIL_RC:+exit $FAIL_RC; }$FAIL_PENDING path(s) cannot be copied, $FAIL_UNTESTED not tried yet, $FAIL_COPIED copied${FAIL_PATHS:+; paths: $FAIL_PATHS}${FAIL_STDERR:+; stderr: $FAIL_STDERR}${FAIL_REASON:+; reason: $FAIL_REASON}"
  fi
}
# run_checkpoint ADAPTER FUNCTION ARGS…: one adapter, with its outcome recorded.
run_checkpoint() {
  _ad="$1"; shift
  FAIL_RC="" FAIL_REASON="" FAIL_STDERR="" FAIL_PATHS="" FAIL_PENDING=0 FAIL_UNTESTED=0 FAIL_COPIED=0
  if "$@"; then record_ok "$_ad"; else record_fail "$_ad"; failures=$((failures + 1)); fi
}
elapsed() {
  _s=$(( $(now) - $1 ))
  if [ "$_s" -ge 60 ]; then printf '%dm%02ds' $((_s / 60)) $((_s % 60)); else printf '%ds' "$_s"; fi
}
count_files() { find "$1" -type f 2>/dev/null | wc -l | tr -d ' '; }
tree_size() { du -sh "$1" 2>/dev/null | cut -f1; }
# A name as a literal rsync pattern: [ ] * ? and \ would otherwise be wildcards.
literal() { printf '%s' "$1" | sed 's/[][*?\\]/\\&/g'; }

# `find -newer` is a strict comparison. A file written in the same filesystem
# timestamp tick as a checkpoint marker would otherwise be skipped forever.
# Keep a small overlap at every successful boundary; an occasional repeat copy
# is harmless, while a missed transcript/config is not.
mark_checkpoint_floor() {
  touch -d '2 seconds ago' "$1" 2>/dev/null || touch "$1"
}

# rsync exit 24 is "partial transfer due to vanished source files": between
# building its file list and reading them, something deleted files the listing
# still named. Both tree copies are exposed to it — a restore walks the bucket
# for minutes while a harness prunes transcript scratch, and a checkpoint copies
# a live tree the harnesses are still writing. What vanishes is the scratch
# itself, so nothing durable is lost and the copy is otherwise complete.
# Treating it as a failure once refused to boot the Space at all.
# Single-file copies below keep the strict test: there, a vanished source is
# exactly the file we were asked for.
#
# `.~tmp~` is where --delay-updates keeps a file until its rename. An rsync
# that died left some behind in the durable trees; they are never state, so no
# restore brings one back and no checkpoint copies one out again.
# --temp-dir: every rsync that writes onto $DATA_DIR keeps its temporaries on
# LOCAL disk. Its default temporary is `.<name>.XXXXXX` beside the target, and
# the bucket mount refuses to create any name starting with `._` (EACCES), so
# every `_`-prefixed file (`__init__.py`, `_config.yml`) failed with exit 23.
# A temporary in --temp-dir is `<name>.XXXXXX` and never on the mount. Its
# rename to $DATA_DIR crosses filesystems (EXDEV), so rsync copies it to
# `.~tmp~/<name>` there and --delay-updates renames that into place at the
# end. --delay-updates is what keeps this atomic: without it, rsync answers
# EXDEV by writing over the target in place. So the two always go together,
# and the directory is one per pass, removed when the pass ends.
rsync_tree() {
  bounded "rsync from ${SRC_DESC:-$DATA_DIR}" "" rsync --exclude '.~tmp~/' --exclude '**/.~tmp~/***' "$@"; _rs_rc=$?
  [ "$_rs_rc" -eq 24 ] && _rs_rc=0
  return "$_rs_rc"
}

# ---------- the restore's time budget ----------
#
# One budget for the whole restore (AGENT_STATE_BUDGET seconds from the moment
# it started): every step that can block — bucket discovery, the backup
# listing, each API transfer, each rsync — runs under `timeout` with at most
# what is left, so a hung mount or API fails the boot with a clear message
# instead of holding it until HF kills the Space at 30 minutes. An adapter
# that runs out does not fall back to anything: it fails, naming the step, and
# the entrypoint refuses to start. DEADLINE is set in an adapter only;
# elsewhere (checkpoints, prune, a slice under an already bounded pool)
# bounded runs its command as it is.
DEADLINE="" KEY="" WORK=""
remaining() { echo $(( DEADLINE - $(now) )); }
# Where an adapter is now; an out-of-time failure names it.
step() { [ -n "$DEADLINE" ] && echo "$1" > "$WORK/step.$KEY"; }
# bounded STEP END COMMAND…: run COMMAND (not a shell function) until END
# (epoch seconds; empty means the deadline) or the deadline, whichever comes
# first. It runs in timeout's own process group, which timeout stops whole on
# expiry — every child of it too — and which is registered for stop_workers,
# so an interrupted restore stops it as well. Stopped by the deadline, it
# records STEP in $WORK/exhausted.$KEY. Returns COMMAND's status, or 124/137
# when it was stopped.
bounded() {
  _bs="$1" _be="${2:-$DEADLINE}"; shift 2
  [ -n "$DEADLINE" ] || { guard "$@"; return; }
  [ "$_be" -gt "$DEADLINE" ] && _be="$DEADLINE"
  step "$_bs"
  _bl=$(( _be - $(now) ))
  if [ "$_bl" -le 0 ]; then
    [ "$_be" -ge "$DEADLINE" ] && echo "$_bs" > "$WORK/exhausted.$KEY"
    return 124
  fi
  timeout -k 5 "$_bl" "$@" &
  _bp=$!
  echo "$_bp" > "$WORK/pgid.$KEY.$_bp"
  wait "$_bp"; _brc=$?
  rm -f "$WORK/pgid.$KEY.$_bp"
  if { [ "$_brc" -eq 124 ] || [ "$_brc" -eq 137 ]; } && [ "$(now)" -ge "$DEADLINE" ]; then
    echo "$_bs" > "$WORK/exhausted.$KEY"
  fi
  return "$_brc"
}

# Each adapter's filters, in ONE place, for both directions and for every slice
# of a parallel restore. Checkpoints enumerate files explicitly via
# --files-from, and excluding just a directory name does not exclude its
# explicitly listed descendants: subtree patterns (`**/x/***`, or `/x/***` for
# the top level only) cover both the directory and everything under it.
#
#   codex  tmp/ holds one `arg0/codex-arg0XXXXXX/.lock` per process that ever
#          ran (1,888 in the bucket, 9 live); plugins/ held only cache/ — the
#          curated plugins Codex downloads again — and its install staging.
#   claude backups/ come back as the newest few only (restore_claude_backups).
#          file-history/ is kept: it is what /rewind restores edited files from,
#          for resumed conversations too.
rsync_adapter() {
  _dir="$1" _key="$2"; shift 2
  case "$_key" in
    codex)
      rsync_tree --exclude '*.sqlite*' --exclude '*.db' --exclude '*.db-*' \
        --exclude '*-wal' --exclude '*-shm' --exclude '**/db-backups/***' \
        --exclude '**/cache/***' --exclude '**/.tmp/***' --exclude '**/mcp-oauth-locks/***' \
        --exclude '/tmp/***' --exclude '/plugins/.remote-plugin-install-staging/***' "$@" ;;
    claude)
      # skills/synced/ is Claude Code's cache of the account's claude.ai skills,
      # downloaded again on start, so it is never checkpointed or restored.
      # (Before #265 moved rsync temp files to local disk, their `__init__.py`
      # files also triggered EACCES on the bucket's `._` temp-name restriction.)
      if [ "$_dir" = restore ]; then rsync_tree --exclude '/backups/***' --exclude '/skills/synced/***' "$@"
      else rsync_tree --exclude '/skills/synced/***' "$@"; fi ;;
    fx)
      rsync_tree --exclude '*.lock' --exclude 'index.pending' "$@" ;;
    pi) rsync_tree --exclude '*.lock' --exclude '/bin/***' --exclude '/tmp/***' "$@" ;;
    antigravity)
      # Databases go through checkpoint_antigravity, never a raw copy. On a
      # restore, the valid live databases restore_antigravity listed stay as
      # they are.
      if [ "$_dir" = checkpoint ]; then set -- --exclude '*.db' "$@"; fi
      if [ "$_dir" = restore ] && [ -s "${AGY_RESTORE_KEEP:-}" ]; then set -- --exclude-from="$AGY_RESTORE_KEEP" "$@"; fi
      rsync_tree --exclude '*-wal' --exclude '*-shm' --exclude '*.lock' \
        --exclude '/antigravity-cli/bin/***' --exclude '/antigravity-cli/log/***' \
        --exclude '/antigravity-cli/crashes/***' --exclude '/antigravity-cli/updater/***' \
        --exclude '/antigravity-cli/presence/***' "$@" ;;
    home)
      # User dotfiles and skills only. Managed harnesses use their own adapters
      # and local symlinks; those, the caches and what tools regenerate
      # (HOME_EXCLUDED), rollback/bucket-relink dirs, locks, SQLite sidecars,
      # and symlinks (--no-links after $@'s -a) never cross between live $HOME
      # and $AM_DURABLE_HOME.
      for _ht in $HOME_EXCLUDED; do set -- --exclude "/$_ht/***" "$@"; done
      rsync_tree \
        --exclude '/*.pre-agent-state*' --exclude '/*.pre-agent-state*/***' \
        --exclude '**/*.pre-agent-state*' --exclude '**/*.pre-agent-state*/***' \
        --exclude '/*.bucket-*' --exclude '/*.bucket-*/***' \
        --exclude '**/*.bucket-*' --exclude '**/*.bucket-*/***' \
        --exclude '*-wal' --exclude '*-shm' --exclude '*.lock' \
        "$@" --no-links ;;
    *-files)
      rsync_tree --exclude 'checkpoints' --exclude '*.db' --exclude '*.db-*' \
        --exclude '*.sqlite*' --exclude '*-wal' --exclude '*-shm' "$@" ;;
    *)
      rsync_tree "$@" ;;
  esac
}

# find_tree KEY ROOT SECONDS EXPRESSION…: `find` over one adapter's tree, live
# or durable, from inside it (paths come out as ./…), never descending into
# the trees rsync_adapter keeps out of both directions. EXPRESSION is the rest
# of the find expression: what to match, and what to do with it. It must name
# its action (-print, -print0): left to find's default, the skipped trees' own
# names would be printed too. SECONDS, unless empty, is the longest it may run
# (then `timeout` stops it: exit 124).
# Only home's trees are skipped: they can hold many times the files it saves,
# and no checkpoint writes into them. What the other adapters exclude is a few
# files, left to rsync's filters as before. A tree is a directory (-type d): a
# file of that name is copied by rsync's /tree/*** and downloaded past the
# mirror's tree/*, so it is listed here too.
find_tree() {
  _ft_key="$1" _ft_root="$2" _ft_limit="$3"; shift 3
  case "$_ft_key" in
    home)
      set -- \) -type d -o -name '*.pre-agent-state*' -o -name '*.bucket-*' \) -prune -o \( "$@" \)
      _ft_or=''
      for _ht in $HOME_EXCLUDED; do set -- -path "./$_ht" $_ft_or "$@"; _ft_or=-o; done
      set -- \( \( "$@" ;;
  esac
  if [ -n "$_ft_limit" ]; then (cd "$_ft_root" && timeout "$_ft_limit" find . "$@")
  else (cd "$_ft_root" && find . "$@"); fi
}
# The files of a live tree that are its state; "$@" ends the find expression,
# as for find_tree. For home those are the files its checkpoint copies; for
# the other adapters every file, as before. One listing answers both questions
# asked of a live tree: what changed since the last pass (find_changed_files),
# and whether it held any state before a restore (restore_tree).
find_live_files() {
  _fl_key="$1" _fl_live="$2"; shift 2
  case "$_fl_key" in
    home) find_tree home "$_fl_live" '' -type f ! -name '*-wal' ! -name '*-shm' ! -name '*.lock' "$@" ;;
    *) find_tree "$_fl_key" "$_fl_live" '' -type f "$@" ;;
  esac
}
find_changed_files() { find_live_files "$1" "$2" -newer "$3" -print0; }

restore_flags() {
  if [ -n "$DRY_RUN" ]; then echo '-a --update -n --out-format=%n'; else echo '-a --update'; fi
}

# One slice of a tree: the same transfer root and the same adapter filters as a
# whole-tree rsync, narrowed by include/exclude rules to one part of it. rsync
# never descends an excluded directory, so a slice walks only its own part.
#   all      the whole tree (no pool)
#   files:   the top-level files
#   files:D  the files directly in D
#   tree:D   all of D
#   tree:D/C all of D/C
restore_slice() {
  _key="$1" _durable="$2" _live="$3" _spec="$4"
  # shellcheck disable=SC2046  # restore_flags is a fixed list of flags
  set -- $(restore_flags)
  case "$_spec" in
    all) rsync_adapter restore "$_key" "$@" "$_durable/" "$_live/" ;;
    files:) rsync_adapter restore "$_key" --exclude '/*/' "$@" "$_durable/" "$_live/" ;;
    files:*)
      _d=$(literal "${_spec#files:}")
      rsync_adapter restore "$_key" --include "/$_d/" --exclude "/$_d/*/" --include "/$_d/*" --exclude '/*' \
        "$@" "$_durable/" "$_live/" ;;
    tree:*/*)
      _p="${_spec#tree:}"; _a=$(literal "${_p%%/*}"); _b=$(literal "${_p#*/}")
      rsync_adapter restore "$_key" --include "/$_a/" --include "/$_a/$_b/***" --exclude "/$_a/*" --exclude '/*' \
        "$@" "$_durable/" "$_live/" ;;
    tree:*)
      _d=$(literal "${_spec#tree:}")
      rsync_adapter restore "$_key" --include "/$_d/***" --exclude '/*' "$@" "$_durable/" "$_live/" ;;
    *) echo "agent-state: unknown restore slice '$_spec'" >&2; return 2 ;;
  esac
}

# The slices of a durable tree, NUL-separated: its top-level files, each
# top-level directory, and — for the directories named in $2 — each of their
# subdirectories instead. Listing reads directories only (no stat of their
# contents); symlinks are never followed into.
list_slices() {
  _root="$1" _split="$2"
  printf 'files:\0'
  for _e in "$_root"/* "$_root"/.[!.]* "$_root"/..?*; do
    [ -d "$_e" ] && [ ! -L "$_e" ] || continue
    _n="${_e##*/}"
    case " $_split " in
      *" $_n "*)
        printf 'files:%s\0' "$_n"
        for _c in "$_e"/* "$_e"/.[!.]* "$_e"/..?*; do
          [ -d "$_c" ] && [ ! -L "$_c" ] || continue
          printf 'tree:%s/%s\0' "$_n" "${_c##*/}"
        done ;;
      *) printf 'tree:%s\0' "$_n" ;;
    esac
  done
}

# Every slice of a tree through a pool of at most $JOBS rsyncs. Any failed
# slice fails the tree (xargs exits non-zero when any command did).
parallel_restore() {
  _key="$1" _durable="$2" _live="$3" _split="$4"
  # A tree read from $DATA_DIR itself (no API mirror) gets ONE rsync, under the
  # mount lock restore_adapter holds: on the bucket mount, parallel cold reads
  # are what fails (see restore_source).
  case "$_durable" in "${DATA_DIR%/}"/*) _serial=1 ;; *) _serial=0 ;; esac
  if [ "$JOBS" -le 1 ] || [ "$_serial" = 1 ]; then
    restore_slice "$_key" "$_durable" "$_live" all
    return
  fi
  # The whole pool is one bounded step: timeout stops xargs and every slice.
  _slices="$WORK/slices.$_key"
  list_slices "$_durable" "$_split" > "$_slices"
  bounded "rsync from ${SRC_DESC:-$_durable}" "" \
    xargs -0 -r -n 1 -P "$JOBS" -a "$_slices" sh "$SELF" _part "$_key" "$_durable" "$_live"
}

restore_tree() {
  key="$1" durable="$2" live="$3" split="${4:-}"
  mkdir -p "$durable" "$live"
  stamp_dir="$AM_LOCAL/agent-state-stamps"
  stamp="$stamp_dir/$key"
  # For home, local state is a file its checkpoint copies, and nothing else
  # (find_live_files). By the time home is restored on a fresh container, the
  # restore's own `hf` calls have left their update-check markers in
  # ~/.cache/huggingface. Counting those took the "already populated" branch
  # below on every boot, and the first pass then listed all of $HOME again
  # (29,922 files on 2026-12-30).
  had_local=false
  [ -n "$(find_live_files "$key" "$live" -print -quit 2>/dev/null)" ] && had_local=true
  # --update matters for hot/dev restarts: local disk survives those and can be
  # newer than the last completed bucket checkpoint. A fresh container starts
  # with an empty destination, so the same command performs a full restore.
  if parallel_restore "$key" "$durable" "$live" "$split"; then
    [ -n "$DRY_RUN" ] && return 0
    mkdir -p "$stamp_dir"
    if [ ! -e "$stamp" ]; then
      if [ "$had_local" = true ]; then
        # First deployment over an already-populated local tree: force one
        # checkpoint so newer local files skipped by --update become durable.
        touch -t 197001010000 "$stamp"
      else
        # Fresh container: every local byte came from this durable restore.
        mark_checkpoint_floor "$stamp"
      fi
    fi
  else
    return 1
  fi
}

count0() { tr -cd '\0' < "$1" | wc -c | tr -d ' '; }
# The paths of a NUL-separated list on stdin that are still files, in order.
existing0() { xargs -0 -r sh -c 'for f; do [ -f "$f" ] && printf "%s\0" "$f"; done' sh; }
# batches0 LIST PREFIX MAX_PATHS: cut the NUL-separated LIST (paths under the
# current directory) into PREFIX000001, PREFIX000002, … of at most MAX_PATHS
# paths and BATCH_BYTES bytes each. awk reads lines, so newline and NUL trade
# places on the way in and back on the way out.
batches0() {
  xargs -0 -r stat --printf '%s %n\0' 2>/dev/null < "$1" | tr '\n\000' '\001\n' \
    | awk -v max_n="$3" -v max_b="$BATCH_BYTES" -v pfx="$2" '
      { size = $1 + 0; path = substr($0, index($0, " ") + 1)
        if (n > 0 && (n >= max_n || bytes + size > max_b)) { close(f); k++; n = 0; bytes = 0 }
        f = sprintf("%s%06d", pfx, k + 1); print path > f; n++; bytes += size }'
  for _bf in "$2"??????; do
    [ -e "$_bf" ] || continue
    tr '\n\001' '\000\n' < "$_bf" > "$_bf.z" && mv -f "$_bf.z" "$_bf"
  done
}

# One adapter's changed files to its durable tree.
#
# It used to be one rsync of one list, all or nothing: a list that failed left
# the stamp where it was, so the next pass sent the same list plus whatever had
# changed since, failed on the same file again, and so on — one bad path held
# back every other file of the adapter for as long as it existed. Now:
#
#   - The changed files go in batches (BATCH_FILES, BATCH_BYTES), one rsync
#     each. A batch that copied is durable whatever happens to the next.
#   - A batch that fails is cut in half and the halves are tried, first half
#     first and all the way down to single paths before the second, so every
#     pass ends with paths that are known good (copied) and known bad. A pass
#     spends at most RETRY_MAX rsyncs and RETRY_SECONDS on this.
#   - A path that failed ON ITS OWN is proven bad and goes to `<stamp>.retry`.
#     Those are kept out of the batches and tried as a list of their own, last,
#     on every pass, until they copy or are gone. Only they are reported as the
#     failing paths.
#   - A path the pass did not get to (out of tries, or behind a timeout) is not
#     proven anything: `<stamp>.untested` puts it back into the batches of the
#     next pass, together with whatever changed since.
#   - An rsync stopped by the time limit ends the adapter's pass (one limit per
#     pass is all the lock is held for), and the next pass uses batches half
#     its size (`<stamp>.batch`), down to single paths if it must.
#
# The stamp then moves on: every path it passes was copied, or is in one of
# the two lists. Unchanged: each rsync still writes temporaries and renames
# them at its end (--delay-updates), so no partial file is ever visible; and
# `next` is still taken before the tree is listed, so a file changed during
# the copy is listed again by the next pass.
checkpoint_tree() {
  key="$1" live="$2" durable="$3"
  [ -d "$live" ] || return 0
  stamp_dir="$AM_LOCAL/agent-state-stamps"
  mkdir -p "$durable" "$stamp_dir"
  stamp="$stamp_dir/$key"
  if [ ! -e "$stamp" ]; then
    touch -t 197001010000 "$stamp"
  fi

  # Mark the START of this checkpoint. Any file changed during/after its copy
  # is newer than `next` and will therefore be selected again next time.
  next="$stamp.next.$$"
  retry="$stamp.retry"
  untested="$stamp.untested"
  hint="$stamp.batch"
  ct_work="$stamp.work.$$"
  rm -rf "$ct_work"
  mkdir -p "$ct_work/rsync-tmp"
  mark_checkpoint_floor "$next"
  : > "$ct_work/old"; : > "$ct_work/keep.first"; : > "$ct_work/keep.last"
  : > "$ct_work/untested"; : > "$ct_work/single"
  [ -s "$retry" ] && (cd "$live" && existing0) < "$retry" > "$ct_work/old"
  LC_ALL=C sort -zu "$ct_work/old" > "$ct_work/old.sorted"
  {
    find_changed_files "$key" "$live" "$stamp"
    [ -s "$untested" ] && (cd "$live" && existing0) < "$untested"
  } | LC_ALL=C sort -zu > "$ct_work/found"
  LC_ALL=C comm -z -23 "$ct_work/found" "$ct_work/old.sorted" > "$ct_work/new"

  ct_max="$BATCH_FILES"
  case "$(cat "$hint" 2>/dev/null)" in ''|*[!0-9]*|0) ;; *) ct_max=$(cat "$hint") ;; esac
  [ -s "$ct_work/new" ] && (cd "$live" && batches0 "$ct_work/new" "$ct_work/n." "$ct_max")
  ct_stack=""
  for ct_f in "$ct_work"/n.??????; do [ -e "$ct_f" ] && ct_stack="$ct_stack $ct_f"; done
  # The proven-bad paths, last and in the order the last pass left them (the
  # ones it did not get to first) — unless they are waiting out a timeout.
  ct_waiting=""
  if [ -s "$ct_work/old" ]; then
    if [ -e "$retry.slow" ] && [ $(( $(now) - $(stat -c %Y "$retry.slow" 2>/dev/null || echo 0) )) -lt "$RETRY_SLOW_SECONDS" ]; then
      ct_waiting=1
      cat "$ct_work/old" >> "$ct_work/keep.first"
    else
      rm -f "$retry.slow"
      mv "$ct_work/old" "$ct_work/o.000001"
      ct_stack="$ct_stack $ct_work/o.000001"
    fi
  fi

  ct_tries=0 ct_copied=0 ct_rc="" ct_t0="" ct_stop="" ct_hint=""
  while [ -n "$ct_stack" ]; do
    # shellcheck disable=SC2086  # generated names, no spaces
    set -- $ct_stack
    ct_chunk="$1"; shift; ct_stack="$*"
    ct_base="${ct_chunk##*/}"
    ct_count=$(count0 "$ct_chunk")
    # Where a list goes that this pass does not settle: a piece of the
    # proven-bad list stays proven bad, anything else is simply untested.
    case "$ct_base" in o.*) ct_rest="$ct_work/keep.first" ;; *) ct_rest="$ct_work/untested" ;; esac
    # A whole batch always gets its one rsync; the halves share the budget.
    case "$ct_base" in *.*.*) ct_half=1 ;; *) ct_half=0 ;; esac
    if [ -n "$ct_stop" ] || { [ "$ct_half" -eq 1 ] \
        && { [ "$ct_tries" -ge "$RETRY_MAX" ] || [ $(( $(now) - ct_t0 )) -ge "$RETRY_SECONDS" ]; }; }; then
      cat "$ct_chunk" >> "$ct_rest"
      continue
    fi
    ct_tries=$((ct_tries + ct_half))
    # --files-from means rsync walks only changed LOCAL paths. It does not scan
    # the remote tree every 15 seconds — a critical property on the bucket
    # mount. Destination temporaries close before rename, retaining the prior
    # object if this process dies during transfer.
    # --temp-dir on local disk: see rsync_tree.
    rsync_adapter checkpoint "$key" -a -r --from0 --files-from="$ct_chunk" --delay-updates \
      --temp-dir="$ct_work/rsync-tmp" "$live/" "$durable/" 2> "$ct_work/err"; ct_one=$?
    if [ "$ct_one" -eq 0 ]; then
      cat "$ct_work/err" >&2
      ct_copied=$((ct_copied + ct_count))
      continue
    fi
    [ -n "$ct_t0" ] || ct_t0=$(now)
    # The first failure is the one reported, unless a single path is found to
    # blame: that one's message names the real cause.
    if [ -z "$ct_rc" ] || { [ "$ct_count" -le 1 ] && [ ! -s "$ct_work/single" ]; }; then
      ct_rc="$ct_one"
      cp "$ct_work/err" "$ct_work/err.report"
      cat "$ct_work/err" >&2
    fi
    if [ "$ct_one" -eq 124 ] || [ "$ct_one" -eq 137 ]; then
      # Stopped by the time limit. Nothing of this list is in place, and
      # trying its halves now would hold the lock for another limit each.
      ct_stop=1
      if [ "$ct_count" -le 1 ]; then
        cat "$ct_chunk" >> "$ct_work/keep.last"; cat "$ct_chunk" >> "$ct_work/single"
        : > "$retry.slow"
      else
        cat "$ct_chunk" >> "$ct_rest"
        case "$ct_base" in o.*) : > "$retry.slow" ;; *) ct_hint=$(( (ct_count + 1) / 2 )) ;; esac
      fi
    elif [ "$ct_count" -le 1 ]; then
      cat "$ct_chunk" >> "$ct_work/keep.last"; cat "$ct_chunk" >> "$ct_work/single"
    else
      split -t '\0' -l $(( (ct_count + 1) / 2 )) "$ct_chunk" "$ct_chunk."
      ct_stack="$(echo "$ct_chunk".??) $ct_stack"
    fi
  done

  # The lists are in place before the stamp moves: killed in between, the next
  # pass lists everything again from the old stamp.
  if [ -n "$ct_hint" ]; then echo "$ct_hint" > "$hint"; else rm -f "$hint"; fi
  ct_status=0
  if [ -s "$ct_work/untested" ]; then
    ct_status=1
    LC_ALL=C sort -zu "$ct_work/untested" > "$untested.next.$$" && mv -f "$untested.next.$$" "$untested"
    FAIL_UNTESTED=$(( FAIL_UNTESTED + $(count0 "$untested") ))
  else
    rm -f "$untested"
  fi
  if [ -s "$ct_work/keep.first" ] || [ -s "$ct_work/keep.last" ]; then
    ct_status=1
    cat "$ct_work/keep.first" "$ct_work/keep.last" > "$retry.next.$$" && mv -f "$retry.next.$$" "$retry"
    # A path that failed on its own may have left its temporary behind. This
    # process holds the checkpoint lock, so no rsync is writing there now.
    tr '\0' '\n' < "$ct_work/single" | sed 's|/[^/]*$||' | LC_ALL=C sort -u | head -n 200 | while IFS= read -r ct_d; do
      ct_t="$durable/$ct_d/.~tmp~"
      [ -d "$ct_t" ] && [ ! -L "$ct_t" ] && guard rm -rf -- "$ct_t"
    done
    FAIL_PENDING=$(( FAIL_PENDING + $(count0 "$retry") ))
    FAIL_PATHS="$FAIL_PATHS${FAIL_PATHS:+, }$(cat "$ct_work/keep.last" "$ct_work/keep.first" | tr '\0' '\n' | head -n 5 | sed 's|^\./||' | paste -sd, - | sed 's/,/, /g')"
  else
    rm -f "$retry" "$retry.slow"
  fi
  if [ "$ct_status" -ne 0 ]; then
    FAIL_RC="$ct_rc"
    FAIL_STDERR=$(grep -v '^$' "$ct_work/err.report" 2>/dev/null | tail -n 5 | paste -sd'|' - | sed 's/|/ | /g')
    FAIL_REASON=$(grep -v -e '^$' -e '^rsync error:' "$ct_work/err.report" 2>/dev/null | head -n 1)
    [ -n "$FAIL_REASON" ] || FAIL_REASON=$(grep -v '^$' "$ct_work/err.report" 2>/dev/null | tail -n 1)
    if [ "$ct_rc" = 124 ] || [ "$ct_rc" = 137 ]; then
      FAIL_REASON="a copy to $durable did not finish within ${STEP_TIMEOUT}s (AGENT_STATE_CHECKPOINT_TIMEOUT)"
    elif [ -z "$ct_rc" ] && [ -n "$ct_waiting" ]; then
      FAIL_REASON="a copy ran into the time limit earlier; these paths are tried again every ${RETRY_SLOW_SECONDS}s"
    fi
    [ -n "$FAIL_REASON" ] || FAIL_REASON="rsync exit $ct_rc"
  fi
  FAIL_COPIED=$((FAIL_COPIED + ct_copied))
  mv "$next" "$stamp"
  rm -rf "$ct_work"
  return "$ct_status"
}

# The newest few Claude config backups, by the millisecond stamp in their
# names — read from the directory listing alone, without a stat per file.
# A listing that failed or was stopped is not an empty one: it fails, rather
# than handing back no backups at all.
newest_claude_backups() {
  _nl="$AM_LOCAL/agent-state-claude-ls.$$"
  if ! bounded "listing $1" "" ls -A "$1" > "$_nl" 2>/dev/null; then rm -f "$_nl"; return 1; fi
  grep -E '^\.claude\.json\.backup\.[0-9]+$' "$_nl" | sort -t . -k 5,5n | tail -n "$2"
  rm -f "$_nl"
}

restore_claude_backups() {
  _src="${1:-$CLAUDE_DURABLE}/backups" _dst="$CLAUDE_CONFIG_DIR/backups"
  [ -d "$_src" ] && [ ! -L "$_src" ] || return 0
  _list="$AM_LOCAL/agent-state-claude-backups.$$"
  if ! newest_claude_backups "$_src" "$KEEP_CLAUDE_BACKUPS" > "$_list"; then
    echo "agent-state: could not list the Claude backups in $_src" >&2
    rm -f "$_list"; return 1
  fi
  if [ -s "$_list" ] && [ -z "$DRY_RUN" ]; then
    mkdir -p "$_dst"
    if ! bounded "rsync from ${SRC_DESC:-$_src}" "" rsync -a --update --files-from="$_list" "$_src/" "$_dst/"; then
      rm -f "$_list"; return 1
    fi
  elif [ -n "$DRY_RUN" ]; then
    cat "$_list"
  fi
  rm -f "$_list"
}

restore_sqlite_tree() {
  durable="$1" live="$2" db_name="$3" checkpoint_name="$4"
  mkdir -p "$durable" "$live"

  if ! restore_tree "$checkpoint_name-files" "$durable" "$live"; then
    return 1
  fi
  [ -n "$DRY_RUN" ] && return 0

  checkpoint="$durable/checkpoints/$checkpoint_name"
  target="$live/$db_name"
  step "checking the restored SQLite database"
  if [ -s "$target" ] && [ "$(sqlite3 "$target" 'PRAGMA quick_check;' 2>/dev/null)" = ok ]; then
    # Local disk survives in-container/dev restarts. Its database can be newer
    # than the last checkpoint (including committed rows still in its WAL), so
    # a valid live database is always the restore authority on a hot restart.
    return 0
  fi

  # Retain an invalid local set for diagnosis, then recover from the last
  # known-good checkpoint. These are explicit ephemeral paths, never bucket
  # objects.
  had_invalid=false
  if [ -e "$target" ] || [ -e "$target-wal" ] || [ -e "$target-shm" ]; then
    had_invalid=true
    invalid_dir="$AM_LOCAL/agent-state-invalid/$checkpoint_name.$(date -u +%Y%m%dT%H%M%SZ).$$"
    mkdir -p "$invalid_dir"
    [ -e "$target" ] && mv "$target" "$invalid_dir/$db_name"
    [ -e "$target-wal" ] && mv "$target-wal" "$invalid_dir/$db_name-wal"
    [ -e "$target-shm" ] && mv "$target-shm" "$invalid_dir/$db_name-shm"
  fi

  if [ -s "$checkpoint" ]; then
    # WAL/SHM are ephemeral coordination files, never part of a restored
    # checkpoint. Removing these explicit local paths cannot touch bucket data.
    rm -f "$target-wal" "$target-shm"
    if ! bounded "rsync from ${SRC_DESC:-$durable}" "" rsync -a "$checkpoint" "$target"; then return 1; fi
  elif [ -s "$durable/$db_name" ]; then
    # One-release compatibility path for state written by the old raw-rsync
    # mechanism. Copy the legacy DB and any WAL so SQLite can recover it; the
    # first successful checkpoint replaces this path as the restore authority.
    _step="rsync from ${SRC_DESC:-$durable}"
    if ! bounded "$_step" "" rsync -a "$durable/$db_name" "$target"; then return 1; fi
    if [ -f "$durable/$db_name-wal" ] && ! bounded "$_step" "" rsync -a "$durable/$db_name-wal" "$target-wal"; then return 1; fi
    if [ -f "$durable/$db_name-shm" ] && ! bounded "$_step" "" rsync -a "$durable/$db_name-shm" "$target-shm"; then return 1; fi
  fi

  if [ "$had_invalid" = true ] && [ ! -s "$target" ]; then
    echo "agent-state: invalid local SQLite state has no durable recovery for $target" >&2
    return 1
  fi
  step "checking the restored SQLite database"
  if [ -s "$target" ] && [ "$(sqlite3 "$target" 'PRAGMA quick_check;' 2>/dev/null)" != ok ]; then
    echo "agent-state: restored SQLite state is invalid for $target" >&2
    return 1
  fi
}

checkpoint_sqlite_tree() {
  live="$1" durable="$2" db_name="$3" checkpoint_name="$4"
  source="$live/$db_name"

  # A harness can write ordinary state before it creates its database (Hermes
  # setup files are a real example). Always publish that file tree first. The
  # database backup is optional until the database itself exists.
  # A file that could not be copied fails the adapter, but no longer keeps the
  # database from being backed up.
  checkpoint_tree "$checkpoint_name-files" "$live" "$durable"; tree_rc=$?
  [ -s "$source" ] || return "$tree_rc"

  sqlite_stamp_dir="$AM_LOCAL/agent-state-stamps"
  sqlite_stamp="$sqlite_stamp_dir/$checkpoint_name-sqlite"
  mkdir -p "$sqlite_stamp_dir"
  # Timestamp-only detection has an equal-tick hole, while deliberately
  # overlapping the marker would rewrite an idle database on rapid successive
  # checkpoints. Record the exact local DB/WAL metadata observed BEFORE the
  # backup instead. A concurrent commit changes the next signature and is
  # therefore picked up by the following checkpoint.
  sqlite_next="$sqlite_stamp.next.$$"
  {
    stat -c 'db|%s|%y|%z' "$source"
    if [ -e "$source-wal" ]; then
      stat -c 'wal|%s|%y|%z' "$source-wal"
    else
      echo 'wal|absent'
    fi
  } > "$sqlite_next"
  if cmp -s "$sqlite_next" "$sqlite_stamp"; then
    rm -f "$sqlite_next"
    return "$tree_rc"
  fi

  stage_dir="$AM_LOCAL/agent-state-snapshots"
  mkdir -p "$stage_dir" "$durable/checkpoints"
  staged="$stage_dir/$checkpoint_name.$$.tmp"
  sqlite_tmp="$stage_dir/$checkpoint_name.$$.rsync-tmp"
  rm -f "$staged"
  escaped=$(printf '%s' "$staged" | sed "s/'/''/g")

  # .backup observes the main DB and WAL through one consistent SQLite read
  # transaction. The staged file is ordinary local storage and is closed before
  # rsync hands it to the bucket. -I: a fresh backup can match the last one in
  # size and mtime (to the second) while its pages differ, and rsync's quick
  # check would then skip it as unchanged.
  if ! sqlite3 "$source" ".timeout 5000" ".backup '$escaped'"; then
    rm -f "$staged" "$sqlite_next"
    FAIL_REASON="SQLite could not back up $source"; FAIL_PATHS="$db_name"
    return 1
  fi
  if [ "$(sqlite3 "$staged" 'PRAGMA quick_check;' 2>/dev/null)" != ok ]; then
    echo "agent-state: refusing invalid SQLite checkpoint for $source" >&2
    rm -f "$staged" "$sqlite_next"
    FAIL_REASON="the backup of $source is not a valid database; the previous checkpoint is kept"; FAIL_PATHS="$db_name"
    return 1
  fi
  # --temp-dir on local disk: see rsync_tree.
  rm -rf "$sqlite_tmp"; mkdir -p "$sqlite_tmp"
  guard rsync -a -I --delay-updates --temp-dir="$sqlite_tmp" "$staged" "$durable/checkpoints/$checkpoint_name" 2> "$staged.err"; sqlite_rc=$?
  rm -rf "$sqlite_tmp"
  cat "$staged.err" >&2
  if [ "$sqlite_rc" -ne 0 ]; then
    FAIL_RC="$sqlite_rc" FAIL_PATHS="checkpoints/$checkpoint_name"
    FAIL_REASON=$(grep -v -e '^$' -e '^rsync error:' "$staged.err" | head -n 1)
    [ -n "$FAIL_REASON" ] || FAIL_REASON="rsync exit $sqlite_rc copying the database checkpoint"
    rm -f "$staged" "$staged.err" "$sqlite_next"
    return 1
  fi
  rm -f "$staged" "$staged.err"
  mv "$sqlite_next" "$sqlite_stamp"
  return "$tree_rc"
}

# Antigravity's databases, as `find` lists them under a tree with
# antigravity-cli/ and config/ at its top ($1; from $3, when given, down): every
# `*.db`, and every database whose WAL holds frames (newer than $2, when
# given), outside the folders the adapter keeps local.
agy_databases() {
  (cd "$1" && find "${3:-.}" \( -path ./antigravity-cli/bin -o -path ./antigravity-cli/log \
      -o -path ./antigravity-cli/crashes -o -path ./antigravity-cli/updater \
      -o -path ./antigravity-cli/presence \) -prune \
    -o -type f \( -name '*.db' -o \( -name '*.db-wal' -size +32c \) \) ${2:+-newer "$2"} -print) \
    | sed 's/-wal$//; s|^\./||'
}

# A path as a SQLite URI filename (only %, ? and # need escaping in a path).
sqlite_uri() { printf 'file:%s' "$1" | sed 's/%/%25/g; s/?/%3f/g; s/#/%23/g'; }

# A consistent copy of one Antigravity database, validated, to $2. agy's files
# are only read: while agy has the database open (a -wal or -shm beside it) a
# read-only connection shares them; once it has closed it, everything is in
# the main file, which is read immutable so no sidecar is created, and the copy
# is refused if the file changed meanwhile.
agy_backup() {
  _src="$1" _dst="$2"
  rm -f "$_dst"
  _esc=$(printf '%s' "$_dst" | sed "s/'/''/g")
  if [ -e "$_src-wal" ] || [ -e "$_src-shm" ]; then
    sqlite3 "$(sqlite_uri "$_src")?mode=ro" ".timeout 5000" ".backup '$_esc'" || return 1
  else
    _before=$(stat -c '%s|%Y|%i' "$_src") || return 1
    sqlite3 "$(sqlite_uri "$_src")?immutable=1" ".backup '$_esc'" || return 1
    [ "$(stat -c '%s|%Y|%i' "$_src" 2>/dev/null)" = "$_before" ] || return 1
  fi
  [ "$(sqlite3 "$_dst" 'PRAGMA quick_check;' 2>/dev/null)" = ok ]
}

# Antigravity: the file tree as usual (databases excluded), then a consistent
# `.backup` of every database whose file or WAL changed since the last pass.
# Each database lands at its own path in the durable tree, so a restore is a
# plain tree copy. Failures are per database: the stamp moves on, and one that
# could not be copied is tried again on the next passes (antigravity-db.retry,
# "<tries> <path>"). After AGY_DB_TRIES failed passes in a row it is logged
# once and left until it changes again, so one corrupt file neither fails
# every checkpoint nor brings every other database along with it. "Changes" is
# judged by the DB/WAL metadata (antigravity-db.left, "<sig> <path>"), not by
# the stamp: the stamp keeps a 2 s overlap on purpose, so a file written just
# before a pass is listed again by the next one without having changed. The
# signature has nanosecond mtime and ctime, as in checkpoint_sqlite_tree:
# SQLite rewrites pages in place, so size and inode alone miss a commit, and so
# does a whole-second mtime. It is taken BEFORE the backup attempt, so a commit
# landing after the failure changes it and is tried on the next pass.
AGY_DB_TRIES=3
agy_db_sig() { stat -c '%s|%.9Y|%.9Z|%i' "$1" "$1-wal" 2>/dev/null | paste -sd, -; }
checkpoint_antigravity() {
  live="$1" durable="$2"
  [ -d "$live" ] || return 0
  # As for opencode and Hermes: a file that fails does not skip the databases.
  checkpoint_tree antigravity "$live" "$durable"; agy_tree_rc=$?
  db_stamp="$AM_LOCAL/agent-state-stamps/antigravity-db"
  db_retry="$db_stamp.retry"
  db_left="$db_stamp.left"
  [ -e "$db_stamp" ] || touch -t 197001010000 "$db_stamp"
  db_next="$db_stamp.next.$$"
  db_list="$db_stamp.files.$$"
  retry_next="$db_retry.next.$$"
  left_next="$db_left.next.$$"
  mark_checkpoint_floor "$db_next"
  { agy_databases "$live" "$db_stamp"; [ -f "$db_retry" ] && cut -d' ' -f2- "$db_retry"; } | sort -u > "$db_list"
  : > "$retry_next"
  # Left databases that have not changed stay left; any other entry is dropped.
  [ -f "$db_left" ] && while IFS= read -r line; do
    rel=${line#* }
    [ -e "$live/$rel" ] && [ "$(agy_db_sig "$live/$rel")" = "${line%% *}" ] && printf '%s\n' "$line"
  done < "$db_left" > "$left_next"
  [ -f "$left_next" ] || : > "$left_next"
  stage_dir="$AM_LOCAL/agent-state-snapshots"
  mkdir -p "$stage_dir"
  staged="$stage_dir/antigravity.$$.tmp"
  agy_tmp="$stage_dir/antigravity.$$.rsync-tmp"
  rm -rf "$agy_tmp"; mkdir -p "$agy_tmp"
  db_failed=0
  while IFS= read -r rel; do
    [ -s "$live/$rel" ] || continue
    awk -v r="$rel" '{ sub(/^[^ ]+ /, "") } $0 == r { found = 1; exit } END { exit !found }' "$left_next" && continue
    sig=$(agy_db_sig "$live/$rel")
    if agy_backup "$live/$rel" "$staged"; then
      mkdir -p "$(dirname "$durable/$rel")"
      # -I, as in checkpoint_sqlite_tree: same size and second is not "unchanged".
      # --temp-dir on local disk: see rsync_tree.
      guard rsync -a -I --delay-updates --temp-dir="$agy_tmp" "$staged" "$durable/$rel" && continue
    fi
    tries=$(awk -v r="$rel" '{ n = $1; sub(/^[0-9]+ /, "") } $0 == r { print n; exit }' "$db_retry" 2>/dev/null)
    tries=$(( ${tries:-0} + 1 ))
    if [ "$tries" -ge "$AGY_DB_TRIES" ]; then
      durable_log "antigravity: could not take a consistent copy of $live/$rel after $tries passes; leaving it until it changes"
      printf '%s %s\n' "$sig" "$rel" >> "$left_next"
    else
      echo "agent-state: could not take a consistent copy of $live/$rel; retrying next pass" >&2
      printf '%s %s\n' "$tries" "$rel" >> "$retry_next"
      db_failed=1
      FAIL_PENDING=$((FAIL_PENDING + 1)); FAIL_PATHS="$FAIL_PATHS${FAIL_PATHS:+, }$rel"
      [ -n "$FAIL_REASON" ] || FAIL_REASON="could not take a consistent copy of a database"
    fi
  done < "$db_list"
  rm -rf "$staged" "$db_list" "$agy_tmp"
  mv "$retry_next" "$db_retry"
  mv "$left_next" "$db_left"
  mv "$db_next" "$db_stamp"
  [ "$db_failed" -eq 0 ] && [ "$agy_tree_rc" -eq 0 ]
}

# A live database that is valid is the restore authority on a hot restart: it
# can hold committed rows newer than its last checkpoint, some still in its
# WAL, so a newer `.backup` must not replace it (the opencode/Hermes rule, per
# database). The valid ones are kept out of the restore; an invalid one is moved
# aside for diagnosis so its checkpoint comes back in its place.
restore_antigravity() {
  durable="$1"
  mkdir -p "$ANTIGRAVITY_LIVE"
  AGY_RESTORE_KEEP=""
  if [ -z "$DRY_RUN" ]; then
    AGY_RESTORE_KEEP="$WORK/antigravity-keep"
    : > "$AGY_RESTORE_KEEP"
    step "checking the live Antigravity databases"
    agy_databases "$ANTIGRAVITY_LIVE" | while IFS= read -r rel; do
      db="$ANTIGRAVITY_LIVE/$rel"
      if [ -s "$db" ] && [ "$(sqlite3 "$(sqlite_uri "$db")?mode=ro" 'PRAGMA quick_check;' 2>/dev/null)" = ok ]; then
        # An rsync pattern: anchored, wildcards escaped.
        printf '/%s\n' "$rel" | sed 's/[][*?\\]/\\&/g' >> "$AGY_RESTORE_KEEP"
      else
        aside="$AM_LOCAL/agent-state-invalid/antigravity.$(date -u +%Y%m%dT%H%M%SZ).$$/$rel"
        mkdir -p "$(dirname "$aside")"
        for f in "$db" "$db-wal" "$db-shm"; do [ -e "$f" ] && mv "$f" "$aside${f#"$db"}"; done
        echo "agent-state: invalid live Antigravity database moved to $aside" >&2
      fi
    done
  fi
  export AGY_RESTORE_KEEP
  restore_tree antigravity "$durable" "$ANTIGRAVITY_LIVE"; _rc=$?
  unset AGY_RESTORE_KEEP
  return "$_rc"
}

# ---------- restore source: the bucket API, not the mount ----------
#
# Every restore read used to go through hf-mount. On 2026-10-19 that mount
# stopped serving reads ~90s into two consecutive boots — each read hung ~90s
# and failed with EIO, rsync exited 23, and the Space never started — while the
# same files downloaded over the bucket API in under a second each. Listing is
# cheap there too: 7,102 Claude files in 2s.
#
# So the restore first pulls each durable tree over the API (`hf buckets sync`)
# into a local MIRROR, with the bucket's mtimes reapplied, and then runs the
# unchanged rsync restore from that mirror instead of from /data. Every rule
# below — adapter filters, newest-N Claude backups, SQLite checkpoint
# validation, the legacy DB fallback, --update for hot restarts — therefore
# behaves exactly as before; it just reads fast local disk. Every boot starts
# from an empty mirror, each attempt fills a fresh directory of its own, and
# only an attempt that completed is restored from: a file left behind by an
# earlier, killed attempt can never reach the live tree. The mirror is deleted
# once the restore is done.
#
# When the API can't be used — no HF_TOKEN (it is optional for this app), the
# bucket can't be discovered, the backup listing fails, or a transfer still
# fails after one retry — the adapter restores straight from $DATA_DIR instead.
# Those reads hold the MOUNT lock: one rsync at a time across ALL adapters.
# That is the only mount read pattern that has held up: parallel cold reads are
# what fails (on a fresh container, 8 parallel rsyncs stopped at 1,538 of 4,689
# files every time, while a single rsync copied all of them, slowly). Parallel
# slices are therefore used only when copying from the local mirror; see
# parallel_restore. Each fallback is logged with its reason.
#
# Without a bucket there is nothing to fetch: a Space whose /data has no bucket
# attached (the entrypoint's ephemeral mode) or a local run restores straight
# from $DATA_DIR, which is then ordinary local disk (still one rsync at a
# time). AGENT_STATE_BUCKET names the bucket where the Space API can't (local
# runs against a bucket, tests).
#
# Each API attempt (backup listing, plan, download) gets at most
# AGENT_STATE_API_TIMEOUT seconds and there is one retry, so a hung API leaves
# most of the budget to the mount.
API_TIMEOUT="${AGENT_STATE_API_TIMEOUT:-240}"
# Files in flight per transfer. Measured on cpu-upgrade against a 4,686-file,
# 2.8 GB tree: 4 → 128s, default → ~63s, 16 → 38s, 64 → 28-30s.
export HF_XET_DATA_MAX_CONCURRENT_FILE_DOWNLOADS="${HF_XET_DATA_MAX_CONCURRENT_FILE_DOWNLOADS:-64}"
MIRROR_ROOT="$AM_LOCAL/agent-state-mirror"
MOUNT_LOCK="$AM_LOCAL/agent-state-mount-read.lock"

# The bucket mounted at $DATA_DIR, from GET /api/spaces/$SPACE_ID — the same
# source visibility.js uses. Prints the bucket id, or nothing when there
# is no bucket at $DATA_DIR (local disk). Returns non-zero, with the
# reason on stderr, when it CANNOT TELL.
bucket_id() {
  [ -n "${AGENT_STATE_BUCKET:-}" ] && { echo "$AGENT_STATE_BUCKET"; return 0; }
  [ -n "${SPACE_ID:-}" ] || return 0 # not a Space: local disk
  _cache="$AM_LOCAL/agent-state-bucket"
  [ -e "$_cache" ] && { cat "$_cache"; return 0; }
  [ -n "${HF_TOKEN:-}" ] || {
    echo "HF_TOKEN is not set; add an HF_TOKEN that can read the bucket for faster, more reliable boots" >&2; return 1; }
  command -v jq >/dev/null 2>&1 || { echo "jq is missing" >&2; return 1; }
  _info=$(bounded "bucket discovery" "$(( $(now) + 90 ))" \
    curl -fsS -m 20 --retry 2 -H "Authorization: Bearer $HF_TOKEN" "https://huggingface.co/api/spaces/$SPACE_ID") \
    || { echo "could not read the Space's volumes from the Hub API" >&2; return 1; }
  _b=$(printf '%s' "$_info" | jq -r --arg m "${DATA_DIR%/}" \
    '.runtime.volumes[]? | select(.type == "bucket" and (.mountPath | rtrimstr("/")) == $m) | .source') \
    || { echo "could not read the Space's volumes from the Hub API answer" >&2; return 1; }
  _b=$(printf '%s\n' "$_b" | head -n 1)
  printf '%s' "$_b" > "$_cache"
  echo "$_b"
}

# Coarse filters for the mirror, in `hf buckets sync` syntax (fnmatch on the
# path relative to the tree root; `*` crosses `/`). They only keep bulk junk
# from being DOWNLOADED; the adapter's rsync filters still apply when the
# mirror is restored, so anything let through here is filtered there as before.
# Fails (with the reason in $_why) when it cannot know what to fetch.
mirror_filters() {
  # rsync's leftover temporaries (see rsync_tree), for every adapter.
  printf '%s\n' '- .~tmp~/*' '- */.~tmp~/*'
  case "$1" in
    codex)
      printf '%s\n' '- tmp/*' '- .tmp/*' '- */.tmp/*' '- cache/*' '- */cache/*' \
        '- db-backups/*' '- */db-backups/*' '- plugins/.remote-plugin-install-staging/*' \
        '- mcp-oauth-locks/*' '- */mcp-oauth-locks/*' \
        '- *.sqlite*' '- *.db' '- *.db-*' '- *-wal' '- *-shm' ;;
    pi)
      printf '%s\n' '- *.lock' '- bin/*' '- tmp/*' ;;
    fx)
      printf '%s\n' '- *.lock' '- index.pending' '- */index.pending' ;;
    antigravity)
      printf '%s\n' '- *-wal' '- *-shm' '- *.lock' '- antigravity-cli/bin/*' '- antigravity-cli/log/*' \
        '- antigravity-cli/crashes/*' '- antigravity-cli/updater/*' '- antigravity-cli/presence/*' ;;
    home)
      for _ht in $HOME_EXCLUDED; do printf '%s\n' "- $_ht/*"; done
      printf '%s\n' \
        '- *.pre-agent-state*' '- *.pre-agent-state*/*' '- */*.pre-agent-state*' '- */*.pre-agent-state*/*' \
        '- *.bucket-*' '- *.bucket-*/*' '- */*.bucket-*' '- */*.bucket-*/*' \
        '- *-wal' '- *-shm' '- *.lock' ;;
    claude)
      # Only the newest few config backups are restored (restore_claude_backups);
      # fetch just those rather than all ~2,400 — which needs a listing we can
      # trust. A failed, hung or unreadable listing is NOT an empty one: it
      # fails this attempt, and the adapter falls back to the mount.
      _ls="$MIRROR_ROOT/$1.backups.json"
      bounded "listing the Claude backups over the API" "$3" \
        hf buckets list "hf://buckets/$2/backups" --format json >"$_ls" 2>"$_ls.err"; _rc=$?
      if [ "$_rc" -ne 0 ]; then
        if [ "$_rc" -eq 124 ] || [ "$_rc" -eq 137 ]; then _why="listing the Claude backups timed out"
        else _why="listing the Claude backups failed (exit $_rc: $(tail -n 1 "$_ls.err"))"; fi
        return 1
      fi
      # For a prefix holding no files hf prints nothing at all and exits 0
      # (checked against the API); anything else must be its JSON array.
      if [ -s "$_ls" ] && ! jq -e 'type == "array" and all(.[]; (.type | type) == "string" and (.path | type) == "string")' \
          "$_ls" >/dev/null 2>&1; then
        _why="the Claude backup listing is not a JSON file list"; return 1
      fi
      if [ -s "$_ls" ]; then
        jq -r '.[] | select(.type == "file") | .path | split("/") | last' "$_ls" \
          | grep -E '^\.claude\.json\.backup\.[0-9]+$' | sort -t . -k 5,5n | tail -n "$KEEP_CLAUDE_BACKUPS" \
          | sed 's|^|+ backups/|'
      fi
      printf '%s\n' '- skills/synced/*' '- backups/*' ;;  # synced skills: see rsync_adapter
  esac
}

# Bucket mtimes back onto the mirror, so the rsync from it preserves them into
# the live tree exactly as `rsync -a` from the mount did: --update decisions on
# a later hot restart and the checkpoint floor both depend on them.
SET_MTIMES='
import json, os, sys
from datetime import datetime
plan, root = sys.argv[1], sys.argv[2]
for line in open(plan):
    op = json.loads(line)
    if op.get("type") != "operation" or op.get("action") != "download" or not op.get("remote_mtime"):
        continue
    t = datetime.fromisoformat(op["remote_mtime"].replace("Z", "+00:00")).timestamp()
    os.utime(os.path.join(root, op["path"]), (t, t))
'

# One attempt: listing (Claude), plan, apply, mtimes — all before $4 — into the
# EMPTY directory $3. Fails with the reason in $_why.
mirror_attempt() {
  _key="$1" _prefix="$2" _mirror="$3" _end="$4"
  _rules="$MIRROR_ROOT/$_key.filters" _plan="$MIRROR_ROOT/$_key.plan.jsonl" _xet="$MIRROR_ROOT/.xet-cache/$_key"
  rm -rf "${_mirror:?}" "$_plan" "${_xet:?}"
  mkdir -p "$_mirror" "$_xet"
  mirror_filters "$_key" "$_prefix" "$_end" > "$_rules" || { rm -rf "${_xet:?}"; return 1; }
  # Plan, then apply the plan: the plan carries each file's bucket mtime, which
  # the download itself does not set. Keep hf_xet's chunk cache in local mirror
  # scratch so boot sync never writes Xet chunks onto a FUSE HF_HOME.
  bounded "fetching over the API (plan)" "$_end" env HF_XET_CACHE="$_xet" hf buckets sync "hf://buckets/$_prefix" "$_mirror" \
    --filter-from "$_rules" --plan "$_plan" --quiet >/dev/null 2>"$_plan.err" \
    && bounded "fetching over the API (download)" "$_end" env HF_XET_CACHE="$_xet" hf buckets sync --apply "$_plan" --quiet \
      >/dev/null 2>>"$_plan.err" \
    && bounded "fetching over the API (mtimes)" "$_end" python3 -c "$SET_MTIMES" "$_plan" "$_mirror" 2>>"$_plan.err"
  _rc=$?
  rm -rf "${_xet:?}"
  [ "$_rc" -eq 0 ] && return 0
  if [ "$_rc" -eq 124 ] || [ "$_rc" -eq 137 ]; then _why="timed out after ${API_TIMEOUT}s"
  else _why="exit $_rc: $(tail -n 1 "$_plan.err")"; fi
  return 1
}

# Pull one durable tree from bucket $3 into a fresh mirror; prints its path.
mirror_tree() {
  _key="$1" _durable="$2" _bucket="$3"
  command -v hf >/dev/null 2>&1 || { echo "the hf CLI is missing" >&2; return 1; }
  command -v jq >/dev/null 2>&1 || { echo "jq is missing" >&2; return 1; }
  case "$_durable" in "${DATA_DIR%/}"/*) ;; *) echo "$_durable is not under $DATA_DIR" >&2; return 1 ;; esac
  _prefix="$_bucket/${_durable#"${DATA_DIR%/}/"}"
  _try=1
  while :; do
    _m="$MIRROR_ROOT/$_key/try$_try" _why=""
    mirror_attempt "$_key" "$_prefix" "$_m" "$(( $(now) + API_TIMEOUT ))" && { echo "$_m"; return 0; }
    rm -rf "${_m:?}"
    # Out of budget: no retry, and no fallback either (restore_source).
    [ -e "$WORK/exhausted.$KEY" ] && { echo "$_why" >&2; return 1; }
    # Out of local disk: retrying another full mirror into $AM_LOCAL will fail
    # the same way; fall straight back to streaming from $DATA_DIR (0 mirror bytes).
    case "$_why" in *"No space left on device"*|*"ENOSPC"*) echo "$_why" >&2; return 1 ;; esac
    [ "$_try" -ge 2 ] && { echo "$_why" >&2; return 1; }
    log "$_key: bucket transfer failed, retrying ($_why)" >&3
    _try=$((_try + 1))
  done
}

# The tree an adapter restores FROM: its API mirror when $DATA_DIR is a bucket
# we can fetch, $DATA_DIR itself otherwise — local disk, or the mount read by a
# single rsync under the mount lock. The bucket was discovered once for the
# whole restore ($WORK/bucket, or $WORK/bucket.why when that failed). A dry
# run lists what the restore would copy from $DATA_DIR and fetches nothing.
restore_source() {
  _key="$1" _durable="$2"
  [ -n "$DRY_RUN" ] && { echo "$_durable"; return 0; }
  if [ -e "$WORK/bucket.why" ]; then
    log "$_key: bucket API not usable ($(cat "$WORK/bucket.why")) — reading $DATA_DIR directly, one rsync at a time (slow)" >&2
    echo "$_durable"; return 0
  fi
  _bucket=$(cat "$WORK/bucket" 2>/dev/null)
  [ -z "$_bucket" ] && { echo "$_durable"; return 0; } # local disk
  # The reason a fetch failed goes to why.$_key; progress (fd 3) to the log.
  if _m=$(mirror_tree "$_key" "$_durable" "$_bucket" 3>&2 2>"$WORK/why.$_key"); then
    : > "$WORK/fetched.$_key"
    log "$_key: fetched over the bucket API ($(count_files "$_m") files, $(tree_size "$_m"))" >&2
    echo "$_m"
  elif [ -e "$WORK/exhausted.$_key" ]; then
    return 1
  else
    log "$_key: could not fetch from bucket $_bucket ($(tail -n 1 "$WORK/why.$_key")) — reading $DATA_DIR directly, one rsync at a time (slow)" >&2
    rm -rf "${MIRROR_ROOT:?}/${_key:?}"
    echo "$_durable"
  fi
}

# ---------- restore: every adapter at once, with progress ----------

# Each restores from $1: the API mirror, or $DATA_DIR directly.
restore_codex() { restore_tree codex "$1" "$CODEX_HOME"; }
# projects/ is most of Claude's bytes in one directory: one slice per project.
restore_claude() {
  restore_tree claude "$1" "$CLAUDE_CONFIG_DIR" "projects file-history" && restore_claude_backups "$1"
}
restore_openclaw() { restore_tree openclaw "$1" "$OPENCLAW_STATE_DIR"; }
restore_pi() { restore_tree pi "$1" "$PI_CODING_AGENT_DIR"; }
restore_opencode() { restore_sqlite_tree "$1" "$OPENCODE_LIVE" opencode.db opencode.db; }
restore_hermes() { restore_sqlite_tree "$1" "$HERMES_LIVE" state.db state.db; }
restore_fx() { restore_tree fx "$1" "$FX_LIVE"; }

# Re-assert the five local harness symlinks inside $HOME_LIVE after restoring
# ordinary dotfiles so nothing from $HOME_DURABLE can ever shadow or replace a
# local harness link.
ensure_home_links() {
  [ -n "$HOME_LIVE" ] || return 0
  mkdir -p "$HOME_LIVE/.local/share" "$HOME_LIVE/.gemini" \
    "$OPENCODE_LIVE" "$HERMES_LIVE" "$FX_LIVE" \
    "$ANTIGRAVITY_LIVE/antigravity-cli" "$ANTIGRAVITY_LIVE/config"
  for _pair in \
    "$HOME_LIVE/.local/share/opencode|$OPENCODE_LIVE" \
    "$HOME_LIVE/.hermes|$HERMES_LIVE" \
    "$HOME_LIVE/.fx|$FX_LIVE" \
    "$HOME_LIVE/.gemini/antigravity-cli|$ANTIGRAVITY_LIVE/antigravity-cli" \
    "$HOME_LIVE/.gemini/config|$ANTIGRAVITY_LIVE/config"; do
    _lnk="${_pair%%|*}"; _tgt="${_pair##*|}"
    if [ -e "$_lnk" ] && [ ! -L "$_lnk" ]; then
      _aside="$_lnk.pre-home-link.$(date -u +%Y%m%dT%H%M%SZ).$$"
      mv "$_lnk" "$_aside" || return 1
    fi
    ln -sfn "$_tgt" "$_lnk" || return 1
  done
}

restore_home() {
  [ "$HOME_ENABLED" = 1 ] || return 0
  restore_tree home "$1" "$HOME_LIVE" || return 1
  [ -n "$DRY_RUN" ] || ensure_home_links
}
checkpoint_home() {
  [ "$HOME_ENABLED" = 1 ] || return 0
  checkpoint_tree home "$1" "$2"
}

ADAPTERS="codex claude openclaw pi opencode hermes fx antigravity"
[ "$HOME_ENABLED" = 1 ] && ADAPTERS="$ADAPTERS home"
live_of() {
  case "$1" in
    codex) echo "$CODEX_HOME" ;; claude) echo "$CLAUDE_CONFIG_DIR" ;;
    pi) echo "$PI_CODING_AGENT_DIR" ;;
    openclaw) echo "$OPENCLAW_STATE_DIR" ;; opencode) echo "$OPENCODE_LIVE" ;; hermes) echo "$HERMES_LIVE" ;;
    fx) echo "$FX_LIVE" ;; antigravity) echo "$ANTIGRAVITY_LIVE" ;; home) echo "$HOME_LIVE" ;;
  esac
}
durable_of() {
  case "$1" in
    codex) echo "$CODEX_DURABLE" ;; claude) echo "$CLAUDE_DURABLE" ;;
    pi) echo "$PI_DURABLE" ;;
    openclaw) echo "$OPENCLAW_DURABLE" ;; opencode) echo "$OPENCODE_DURABLE" ;; hermes) echo "$HERMES_DURABLE" ;;
    fx) echo "$FX_DURABLE" ;; antigravity) echo "$ANTIGRAVITY_DURABLE" ;; home) echo "$HOME_DURABLE" ;;
  esac
}

# One adapter's restore from wherever restore_source says. Reading $DATA_DIR
# directly, it first takes the mount lock, waiting within the budget, and holds
# it until every read of its own is done: mount reads run strictly one at a
# time across the adapters.
restore_adapter() {
  _src=$(restore_source "$1" "$(durable_of "$1")") || return 1
  case "$_src" in
    "${DATA_DIR%/}"/*)
      SRC_DESC="$_src"
      exec 7>"$MOUNT_LOCK"
      step "waiting for $DATA_DIR (another adapter is reading it)"
      _wait=$(remaining)
      if ! { [ "$_wait" -gt 0 ] && flock -w "$_wait" 7; }; then
        echo "waiting for $DATA_DIR (another adapter was reading it)" > "$WORK/exhausted.$KEY"
        exec 7>&-
        return 1
      fi
      "restore_$1" "$_src"; _rc=$?
      exec 7>&-
      return "$_rc" ;;
  esac
  SRC_DESC="the API mirror"
  "restore_$1" "$_src"; _rc=$?
  # Reclaim this adapter's API mirror immediately rather than holding every
  # adapter's mirror on $AM_LOCAL until the entire boot restore finishes.
  rm -rf "${MIRROR_ROOT:?}/${1:?}"
  return "$_rc"
}

# One adapter, start to finish, with its own progress lines. In a dry run its
# stdout is the list of paths that would be restored.
run_adapter() {
  _name="$1" _t0=$(now)
  if [ -n "$DRY_RUN" ]; then
    restore_adapter "$_name" > "$WORK/$_name.list"; _rc=$?
    log "$_name: $(grep -cv '/$' "$WORK/$_name.list") files would be restored ($(elapsed "$_t0"))"
    : > "$WORK/done.$_name"
    return "$_rc"
  fi
  log "restoring $_name…"
  if restore_adapter "$_name"; then
    _live=$(live_of "$_name")
    log "$_name done: $(count_files "$_live") files, $(tree_size "$_live") in $(elapsed "$_t0")"
    : > "$WORK/done.$_name"
  else
    if [ -e "$WORK/exhausted.$_name" ]; then
      log "$_name FAILED after $(elapsed "$_t0"): out of time — the restore budget (AGENT_STATE_BUDGET=${BUDGET}s) ran out during: $(cat "$WORK/exhausted.$_name")" >&2
    else
      log "$_name FAILED after $(elapsed "$_t0")" >&2
    fi
    : > "$WORK/failed.$_name"
    return 1
  fi
}

# Every $HEARTBEAT seconds, the files already on the LOCAL side of each adapter
# still restoring — counting there costs nothing, unlike walking the bucket —
# and how much of the budget is left.
heartbeat() {
  _parent="$1" _t0="$2" _sp=""
  # Killed, take the pending sleep with it: a sleep left behind keeps the
  # restore's stdout open, and whoever reads that output waits on it.
  trap 'kill $_sp 2>/dev/null; exit 0' TERM INT HUP
  while :; do
    sleep "$HEARTBEAT" & _sp=$!
    wait "$_sp"
    kill -0 "$_parent" 2>/dev/null || exit 0
    _line=""
    for _a in $ADAPTERS; do
      [ -e "$WORK/done.$_a" ] || [ -e "$WORK/failed.$_a" ] && continue
      # While an adapter is still downloading, its files are in the API mirror,
      # not yet on the live side — count those, or the log reads "0 files".
      if [ -d "$MIRROR_ROOT/$_a" ] && [ ! -e "$WORK/fetched.$_a" ]; then
        _line="$_line, $_a $(count_files "$MIRROR_ROOT/$_a") files fetched"
      else
        _line="$_line, $_a $(count_files "$(live_of "$_a")") files"
      fi
    done
    _left=$(remaining); [ "$_left" -lt 0 ] && _left=0
    [ -n "$_line" ] && log "still restoring after $(elapsed "$_t0") ($(elapsed "$(( $(now) - _left ))") of the budget left): ${_line#, } on local disk so far"
  done
}

# The last resort behind the per-step timeouts: a few seconds after the budget
# has run out, anything still running (a stat or listing of a hung mount is not
# under a timeout of its own) is stopped and the restore fails closed.
watchdog() {
  _parent="$1" _sp=""
  trap 'kill $_sp 2>/dev/null; exit 0' TERM INT HUP
  sleep "$(( DEADLINE + WATCHDOG_GRACE - $(now) ))" & _sp=$!
  wait "$_sp"
  kill -USR1 "$_parent" 2>/dev/null
}

failures=0

if [ "$MODE" = _part ]; then
  restore_slice "$2" "$3" "$4" "$5"
  exit $?
fi

if [ "$MODE" = _adapter ]; then
  # One adapter in its own process group (the restore starts it under setsid),
  # so an interrupted restore can stop it and every xargs, slice and rsync
  # under it in one kill — not just this shell.
  WORK="$2" KEY="$3" DEADLINE="${AGENT_STATE_DEADLINE:?}"
  echo "$$" > "$WORK/pgid.$3"
  run_adapter "$3"
  exit $?
fi

# ---------- migrate-antigravity: a legacy ~/.gemini/{antigravity-cli,config} ----------
# The entrypoint's one-time move of a real directory that an agy run before the
# links existed left in HOME. Its files go to the durable tree with the
# adapter's filters (no WAL/SHM, locks, logs, crash dumps, updater, binaries),
# and each database through agy_backup, so committed rows still in a WAL come
# along and the durable copy is one valid database. A database that cannot be
# copied is named and stays in the rollback copy the entrypoint keeps; it does
# not stop the boot.
if [ "$MODE" = migrate-antigravity ]; then
  legacy="${2:-}"; legacy="${legacy%/}"
  name="${legacy##*/}" parent="${legacy%/*}"
  case "$name" in
    antigravity-cli|config) ;;
    *) echo "usage: $0 migrate-antigravity <dir named antigravity-cli or config>" >&2; exit 2 ;;
  esac
  mkdir -p "$ANTIGRAVITY_DURABLE"
  stage_dir="$AM_LOCAL/agent-state-snapshots"
  # --temp-dir on local disk, with --delay-updates: see rsync_tree.
  migrate_tmp="$stage_dir/antigravity-migrate.$$.rsync-tmp"
  rm -rf "$migrate_tmp"; mkdir -p "$stage_dir" "$migrate_tmp"
  if ! rsync_adapter checkpoint antigravity -a --update --delay-updates --temp-dir="$migrate_tmp" "$legacy" "$ANTIGRAVITY_DURABLE/"; then
    rm -rf "$migrate_tmp"
    echo "agent-state: could not migrate $legacy" >&2; exit 1
  fi
  staged="$stage_dir/antigravity-migrate.$$.tmp"
  moved=0 skipped=0
  list="$stage_dir/antigravity-migrate.$$.list"
  agy_databases "$parent" "" "./$name" > "$list"
  while IFS= read -r rel; do
    src="$parent/$rel" dst="$ANTIGRAVITY_DURABLE/$rel"
    # --update, as for every other file: a newer durable copy stays.
    if [ -e "$dst" ] && [ "$dst" -nt "$src" ] && { [ ! -e "$src-wal" ] || [ "$dst" -nt "$src-wal" ]; }; then continue; fi
    if agy_backup "$src" "$staged" && mkdir -p "$(dirname "$dst")" && rsync -a --delay-updates --temp-dir="$migrate_tmp" "$staged" "$dst"; then
      moved=$((moved + 1))
    else
      echo "agent-state: could not take a consistent copy of $src; it stays in the rollback copy" >&2
      skipped=$((skipped + 1))
    fi
  done < "$list"
  rm -rf "$staged" "$list" "$migrate_tmp"
  log "migrate: $legacy: $moved database(s) copied through SQLite's backup, $skipped left in the rollback copy"
  exit 0
fi

if [ "$MODE" = prune ]; then
  # Junk the excludes above keep out of every restore and checkpoint, but that
  # an older version had already written to the bucket — 10k+ files of it,
  # paid for at every boot. Deletes exactly these paths and nothing else:
  # only under the durable roots, never through a symlink (find does not
  # follow them; rm removes a link, not its target), at most $PRUNE_MAX files.
  WORK=$(mktemp -d "$AM_LOCAL/agent-state-prune.XXXXXX")
  # The entrypoint starts the prune as a process-group leader and stops that
  # group at shutdown; this is how it finds it.
  echo "$$" > "$AM_LOCAL/agent-state-prune.pgid"
  trap 'rm -rf "$WORK" "$AM_LOCAL/agent-state-prune.pgid"' EXIT
  trap 'exit 143' TERM
  trap 'exit 130' INT
  trap 'exit 129' HUP
  budget="$PRUNE_MAX" total=0 t0=$(now)
  # Deletion happens under the checkpoint lock, PRUNE_BATCH files at a time,
  # so a final checkpoint waits for at most one batch. After a batch the lock
  # is left free for as long as the batch held it: a timer checkpoint skips
  # its pass when the lock is taken, and back to back the batches of one large
  # tree made every pass skip for as long as its deletion lasted.
  PRUNE_BATCH="${AGENT_STATE_PRUNE_BATCH:-2000}"
  rm_locked() {
    _rm_rc=0
    split -t '\0' -l "$PRUNE_BATCH" "$1" "$WORK/batch."
    for _b in "$WORK"/batch.*; do
      [ -e "$_b" ] || continue
      flock 9
      _rm_t0=$(now)
      xargs -0 -r -n 64 -P 16 rm -f -- < "$_b" 2> "$WORK/rm.err" || _rm_rc=$?
      flock -u 9
      rm -f "$_b"
      _rm_free=$(( $(now) - _rm_t0 ))
      [ "$_rm_free" -gt 0 ] && sleep "$_rm_free"
    done
    return "$_rm_rc"
  }
  prune_subtree() {
    _base="$1" _rel="$2" _root="$1/$2"
    [ -e "$_root" ] || [ -L "$_root" ] || return 0
    _cur="$_base"
    if [ -L "$_cur" ]; then log "prune: left ${_root#"$DATA_DIR"/} alone (a symlink)"; return 0; fi
    _rest="$_rel"
    while [ -n "$_rest" ]; do
      _part="${_rest%%/*}"
      _cur="$_cur/$_part"
      if [ -L "$_cur" ]; then log "prune: left ${_root#"$DATA_DIR"/} alone (a symlink)"; return 0; fi
      case "$_rest" in
        */*) _rest="${_rest#*/}" ;;
        *) _rest="" ;;
      esac
    done
    [ -d "$_root" ] && [ "$budget" -gt 0 ] || return 0
    find "$_root" \( -type f -o -type l \) -print0 | head -z -n "$budget" > "$WORK/list"
    _n=$(tr -cd '\0' < "$WORK/list" | wc -c | tr -d ' ')
    if [ "$_n" -gt 0 ] && ! rm_locked "$WORK/list"; then
      durable_log "prune: ${_root#"$DATA_DIR"/}: could not remove some files (exit $_rm_rc): $(tail -n 3 "$WORK/rm.err" | paste -sd'|' -)"
    fi
    find "$_root" -depth -type d -empty -delete 2>/dev/null
    budget=$((budget - _n)); total=$((total + _n))
    [ "$_n" -gt 0 ] && log "prune: ${_root#"$DATA_DIR"/}: removed $_n files"
  }
  for rel in .tmp tmp cache mcp-oauth-locks plugins/cache plugins/.remote-plugin-install-staging; do
    prune_subtree "$CODEX_DURABLE" "$rel"
  done
  prune_subtree "$CLAUDE_DURABLE" "skills/synced"
  # The trees tools regenerate, in the bucket home: what the home adapter
  # checkpointed before it left them out, and what was written there while
  # HOME itself was the bucket. Not HOME_MANAGED or HOME_CACHES: see the list.
  if [ "$HOME_ENABLED" = 1 ]; then
    for rel in $HOME_REGENERABLE; do
      prune_subtree "$HOME_DURABLE" "$rel"
    done
  fi
  # Claude config backups beyond the newest few. What to keep and what to
  # delete come from ONE listing, read and acted on while holding the
  # checkpoint lock, so a backup a checkpoint publishes is either in that
  # listing (and ranked) or arrives after the prune has let go.
  _bk="$CLAUDE_DURABLE/backups"
  if [ -d "$_bk" ] && [ ! -L "$_bk" ] && [ "$budget" -gt 0 ]; then
    flock 9
    ls -A "$_bk" | grep -E '^\.claude\.json\.backup\.[0-9]+$' | sort -t . -k 5,5n > "$WORK/backups"
    _all=$(wc -l < "$WORK/backups" | tr -d ' ')
    _drop=$((_all - KEEP_CLAUDE_BACKUPS))
    [ "$_drop" -gt "$budget" ] && _drop="$budget"
    n=0
    if [ "$_drop" -gt 0 ]; then
      head -n "$_drop" "$WORK/backups" | sed "s|^|$_bk/|" | tr '\n' '\0' > "$WORK/list"
      xargs -0 -r -n 64 -P 16 rm -f -- < "$WORK/list"
      n="$_drop"
    fi
    flock -u 9
    [ "$n" -gt 0 ] && log "prune: ${CLAUDE_DURABLE#"$DATA_DIR"/}/backups: removed $n old config backups, kept the newest $KEEP_CLAUDE_BACKUPS"
    total=$((total + n)); budget=$((budget - n))
  fi
  # `.~tmp~` directories an rsync that died left in the durable trees (see
  # rsync_tree). Found without the lock, removed while holding it: a checkpoint
  # is the only writer of these trees, so with the lock held nothing is in
  # flight and whatever is still there is stale — which holds again each time
  # the lock is retaken. Real directories only.
  # Under home/ the listing walks only where a checkpoint writes (find_tree).
  # On 2026-12-30 that was 1,045 of 23,759 directories. Walking them all had
  # run out of time at 19 boots since 2026-11-26 (the durable log), and five
  # stale directories from a week before were still there.
  PRUNE_TMP_SECONDS="${AGENT_STATE_PRUNE_TMP_SECONDS:-300}"
  PRUNE_TMP_BATCH="${AGENT_STATE_PRUNE_TMP_BATCH:-20}"
  for _a in $ADAPTERS; do
    _root=$(durable_of "$_a")
    [ -d "$_root" ] && [ ! -L "$_root" ] || continue
    find_tree "$_a" "$_root" "$PRUNE_TMP_SECONDS" -type d -name '.~tmp~' -prune -print > "$WORK/tmpdirs" 2>/dev/null \
      || durable_log "prune: listing the stale .~tmp~ directories under ${_root#"$DATA_DIR"/} did not finish (exit $?)"
    [ -s "$WORK/tmpdirs" ] || continue
    # PRUNE_TMP_BATCH directories per hold of the lock, so a checkpoint waits
    # for a few removals, not for an adapter's worth.
    n=0 _held=0
    flock 9
    while IFS= read -r _d; do
      case "$_d" in ./.~tmp~|./*/.~tmp~) _d="$_root/${_d#./}" ;; *) continue ;; esac
      if [ "$_held" -ge "$PRUNE_TMP_BATCH" ]; then flock -u 9; _held=0; flock 9; fi
      [ -d "$_d" ] && [ ! -L "$_d" ] || continue
      _held=$((_held + 1))
      if rm -rf -- "$_d" 2> "$WORK/rm.err"; then n=$((n + 1))
      else durable_log "prune: could not remove ${_d#"$DATA_DIR"/}: $(tail -n 1 "$WORK/rm.err")"; fi
    done < "$WORK/tmpdirs"
    flock -u 9
    [ "$n" -gt 0 ] && log "prune: ${_root#"$DATA_DIR"/}: removed $n stale .~tmp~ directories"
  done
  publish_log
  if [ "$total" -gt 0 ]; then
    log "prune: removed $total junk files from the durable state in $(elapsed "$t0")"
    [ "$budget" -le 0 ] && log "prune: stopped at $PRUNE_MAX files; the rest goes on the next boot"
  fi
  exit 0
fi

# Files some process holds open under the live roots. A restore replaces files
# by rename, so a process holding one keeps writing to an unlinked inode while
# the path holds the older copy — and that inode is never checkpointed. This
# happened (2026-10-15): a restore run from a shell inside a running Space
# (whose environment exports these very paths) orphaned six open Codex
# rollouts. At boot no agent runs yet, so the check costs nothing there.
open_in_live_roots() {
  ls -l /proc/[0-9]*/fd 2>/dev/null | awk -v roots="$CODEX_HOME|$CLAUDE_CONFIG_DIR|$OPENCLAW_STATE_DIR|$PI_CODING_AGENT_DIR|$OPENCODE_LIVE|$HERMES_LIVE|$FX_LIVE|$ANTIGRAVITY_LIVE" '
    BEGIN { n = split(roots, r, "|") }
    /^\/proc\/[0-9]+\/fd:$/ { pid = $0; sub(/^\/proc\//, "", pid); sub(/\/fd:$/, "", pid); next }
    / -> / { t = $0; sub(/^.* -> /, "", t)
      for (i = 1; i <= n; i++) if (r[i] != "" && index(t, r[i] "/") == 1) { print "pid " pid ": " t; break } }
  ' | head -n 20
}

if [ "$MODE" = restore ] && [ -z "$DRY_RUN" ]; then
  if [ -z "${AGENT_STATE_FROM_ENTRYPOINT:-}" ]; then
    log "WARNING: restore was not started by the entrypoint. It writes into $CODEX_HOME, $CLAUDE_CONFIG_DIR and the other live trees named by this environment."
  fi
  _open=$(open_in_live_roots)
  if [ -n "$_open" ] && [ -n "${AGENT_STATE_FROM_ENTRYPOINT:-}" ]; then
    # At boot nothing should hold these; if a restart ever left agents
    # running, refusing here would refuse to boot the Space at all. Say so
    # loudly and carry on, as the restore always has.
    echo "agent-state: WARNING: processes still have files open in the live trees; a file the restore replaces is left unlinked under them:" >&2
    echo "$_open" | sed 's/^/  /' >&2
  elif [ -n "$_open" ]; then
    echo "agent-state: refusing to restore: processes have files open in the live trees it would replace:" >&2
    echo "$_open" | sed 's/^/  /' >&2
    echo "agent-state: stop them first, or point every *_LIVE / *_HOME / *_DIR variable at a scratch tree." >&2
    exit 1
  fi
fi

if [ "$MODE" = restore ]; then
  # Every boot is a full restore from nothing: no mirror and no work directory
  # an earlier, killed restore left behind is ever reused. Holding the restore
  # lock, nothing else can be using them.
  rm -rf "${MIRROR_ROOT:?}" "${AM_LOCAL:?}"/agent-state-restore.*
  WORK=$(mktemp -d "$AM_LOCAL/agent-state-restore.XXXXXX")
  KEY=restore DEADLINE=$((START + BUDGET))
  t0=$(now)
  pids=""
  heartbeat $$ "$t0" &
  hb=$!
  watchdog $$ &
  wd=$!
  # Interrupted, stop every adapter's whole process group — its xargs, slice
  # shells, rsyncs and sleeps — and every bounded step's group, and reap them
  # before reporting failure: otherwise they go on changing the live trees
  # after the restore has said it failed. TERM first, KILL after five seconds.
  stop_workers() {
    trap '' INT TERM HUP USR1
    _groups=""
    for _f in "$WORK"/pgid.*; do [ -e "$_f" ] && _groups="$_groups $(cat "$_f")"; done
    for _g in $_groups; do kill -TERM "-$_g" 2>/dev/null; done
    kill -TERM $pids 2>/dev/null
    _i=0
    while [ "$_i" -lt 50 ]; do
      _alive=0
      for _g in $_groups; do kill -0 "-$_g" 2>/dev/null && _alive=1; done
      [ "$_alive" -eq 0 ] && break
      sleep 0.1; _i=$((_i + 1))
    done
    for _g in $_groups; do kill -KILL "-$_g" 2>/dev/null; done
    # KILL is delivered, not done: give the groups a moment to be gone, so a
    # restore that reports failure has really stopped writing.
    _i=0
    while [ "$_i" -lt 20 ]; do
      _alive=0
      for _g in $_groups; do kill -0 "-$_g" 2>/dev/null && _alive=1; done
      [ "$_alive" -eq 0 ] && break
      sleep 0.1; _i=$((_i + 1))
    done
    kill "$hb" "$wd" 2>/dev/null
    wait
  }
  # The watchdog's signal: the budget ran out and something is still running.
  out_of_time() {
    stop_workers
    for _a in $ADAPTERS; do
      [ -e "$WORK/done.$_a" ] || [ -e "$WORK/failed.$_a" ] && continue
      log "$_a FAILED: out of time — the restore budget (AGENT_STATE_BUDGET=${BUDGET}s) ran out during: $(cat "$WORK/step.$_a" 2>/dev/null || echo 'its start')" >&2
    done
    echo "agent-state: restore ran out of its ${BUDGET}s budget (AGENT_STATE_BUDGET); refusing to start rather than wait any longer" >&2
    exit 1
  }
  # The heartbeat and watchdog must not outlive the restore, however it ends.
  trap 'kill $hb $wd 2>/dev/null; rm -rf "$WORK" "$MIRROR_ROOT"' EXIT
  trap 'stop_workers; exit 130' INT
  trap 'stop_workers; exit 143' TERM
  trap 'stop_workers; exit 129' HUP
  trap 'out_of_time' USR1
  # The bucket, discovered once for every adapter.
  if [ -z "$DRY_RUN" ]; then
    if _b=$(bucket_id 2>"$WORK/bucket.err"); then
      printf '%s' "$_b" > "$WORK/bucket"
    elif [ -e "$WORK/exhausted.$KEY" ]; then
      echo "agent-state: restore ran out of its ${BUDGET}s budget (AGENT_STATE_BUDGET) during bucket discovery; refusing to start" >&2
      exit 1
    else
      _why=$(tail -n 1 "$WORK/bucket.err")
      echo "${_why:-bucket discovery failed}" > "$WORK/bucket.why"
    fi
  fi
  [ -n "$DRY_RUN" ] || log "restoring $ADAPTERS from ${DATA_DIR%/}/state, $JOBS rsyncs per large tree, within ${BUDGET}s"
  export AGENT_STATE_DEADLINE="$DEADLINE"
  for a in $ADAPTERS; do
    # Its own process group; -w so the restore waits on it and gets its status
    # even if setsid has to fork to make it a group leader.
    setsid -w sh "$SELF" _adapter "$WORK" "$a" &
    pids="$pids $!"
  done
  for p in $pids; do
    wait "$p" || failures=$((failures + 1))
  done
  kill "$hb" "$wd" 2>/dev/null
  # The last guard: a step that ran out of budget fails the restore, whatever
  # the adapter that ran it went on to report.
  if ls "$WORK"/exhausted.* >/dev/null 2>&1; then
    echo "agent-state: restore ran out of its ${BUDGET}s budget (AGENT_STATE_BUDGET); refusing to start rather than wait any longer" >&2
    [ "$failures" -eq 0 ] && failures=1
  fi
  [ "$failures" -eq 0 ] && log "restore finished in $(elapsed "$t0")"
  # From here on the server expects a checkpoint pass every few seconds.
  [ -z "$DRY_RUN" ] && [ "$failures" -eq 0 ] && pass_done 0
  rm -rf "${MIRROR_ROOT:?}"
else
  run_checkpoint codex checkpoint_tree codex "$CODEX_HOME" "$CODEX_DURABLE"
  run_checkpoint claude checkpoint_tree claude "$CLAUDE_CONFIG_DIR" "$CLAUDE_DURABLE"
  run_checkpoint openclaw checkpoint_tree openclaw "$OPENCLAW_STATE_DIR" "$OPENCLAW_DURABLE"
  run_checkpoint pi checkpoint_tree pi "$PI_CODING_AGENT_DIR" "$PI_DURABLE"
  run_checkpoint opencode checkpoint_sqlite_tree "$OPENCODE_LIVE" "$OPENCODE_DURABLE" opencode.db opencode.db
  run_checkpoint hermes checkpoint_sqlite_tree "$HERMES_LIVE" "$HERMES_DURABLE" state.db state.db
  run_checkpoint fx checkpoint_tree fx "$FX_LIVE" "$FX_DURABLE"
  run_checkpoint antigravity checkpoint_antigravity "$ANTIGRAVITY_LIVE" "$ANTIGRAVITY_DURABLE"
  if [ "$HOME_ENABLED" = 1 ]; then
    run_checkpoint home checkpoint_home "$HOME_LIVE" "$HOME_DURABLE"
  fi
  pass_done "$failures"
  publish_log
fi

[ "$failures" -eq 0 ] || {
  echo "agent-state: $MODE completed with $failures failed adapter(s)" >&2
  exit 1
}
