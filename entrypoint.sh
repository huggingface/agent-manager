#!/bin/sh
# Progress goes to stdout as plain "[boot] …" lines — the Space log viewer is the
# only place the operator can watch a boot, and it garbles \r progress bars.
BOOT_T0=$(date +%s)
boot_elapsed() {
  _s=$(( $(date +%s) - $1 ))
  if [ "$_s" -ge 60 ]; then printf '%dm%02ds' $((_s / 60)) $((_s % 60)); else printf '%ds' "$_s"; fi
}
boot() { echo "[boot] $*"; }
boot "container started; preparing agent state"
PHASE_T0=$BOOT_T0

# Resolve a writable durable root. /data is the mounted bucket; fall back to a
# local (non-persistent) dir so the Space still boots before a bucket is attached.
DATA_DIR="${DATA_DIR:-/data}"
if ! mkdir -p "$DATA_DIR/workspaces" 2>/dev/null; then
  echo "WARN: $DATA_DIR is not writable — running EPHEMERAL (sessions/logins reset on restart)."
  echo "      For durability, attach a private Storage Bucket mounted read-write at /data."
  DATA_DIR="$HOME/data"
  mkdir -p "$DATA_DIR/workspaces"
fi
export DATA_DIR

# NOTE: every var exported below must be listed in NON_SECRET (server/src/
# index.js) — this script runs after the build-time env snapshot, so anything
# exported here would otherwise show up as a detected "secret" in Settings.

# Fast, EPHEMERAL local area for tools / Python envs / package caches. Never the
# /data bucket — object storage is slow for many-small-files and can't mmap or
# lock well, so running libraries from it is painful. These reinstall on demand.
export AM_LOCAL="${AM_LOCAL:-/home/node/local}"
if ! mkdir -p "$AM_LOCAL/bin" 2>/dev/null; then
  # Never fall back onto the bucket: agent state needs POSIX close/locking
  # semantics even when the preferred local prefix is unavailable.
  AM_LOCAL="/tmp/agent-manager-local"
  mkdir -p "$AM_LOCAL/bin"
fi

# Live HOME sits on local POSIX storage so harness symlinks (~/.gemini/*,
# ~/.hermes, ~/.fx, ~/.local/share/opencode) and SQLite/lock files never touch
# the hf-mount FUSE bucket, which can drop symlinks and lacks durable fsync.
# Ordinary user dotfiles and skills in $HOME are restored from and checkpointed
# back to AM_DURABLE_HOME ($DATA_DIR/home) by scripts/agent-state.sh.
export AM_DURABLE_HOME="${AM_DURABLE_HOME:-$DATA_DIR/home}"
export AM_LIVE_HOME="${AM_LIVE_HOME:-$AM_LOCAL/home}"
export HOME="$AM_LIVE_HOME"
mkdir -p "$AM_DURABLE_HOME" "$HOME"

export UV_CACHE_DIR="$AM_LOCAL/uv-cache"

# One state model for every harness:
#   * live files are ordinary local POSIX files under $AM_LOCAL;
#   * the bucket contains closed checkpoints only;
#   * SQLite checkpoints use the online backup API rather than racing copies
#     of a DB, WAL, and SHM.
#
# hf-mount's streaming writer buffers a long-lived append until close. Codex
# keeps its rollout open for the life of a session, so the old sessions symlink
# could lose the whole open epoch on a restart.
export CODEX_DURABLE="$DATA_DIR/state/codex"
export CODEX_HOME="$AM_LOCAL/codex-home"
export CLAUDE_DURABLE="$DATA_DIR/state/claude"
export CLAUDE_CONFIG_DIR="$AM_LOCAL/agent-state/claude"
export OPENCLAW_HOME="$AM_LOCAL/oc-home"
export OPENCLAW_STATE_DIR="$OPENCLAW_HOME/.openclaw"
export OPENCLAW_DURABLE="$DATA_DIR/state/openclaw-backup"
export PI_CODING_AGENT_DIR="$AM_LOCAL/pi-agent"
export PI_AGENT_DIR="$PI_CODING_AGENT_DIR"
export PI_DURABLE="$DATA_DIR/state/pi"
export PI_TELEMETRY=0 PI_SKIP_VERSION_CHECK=1
export OPENCODE_LIVE="$AM_LOCAL/opencode-share"
export OPENCODE_DURABLE="$DATA_DIR/state/opencode"
export HERMES_LIVE="$AM_LOCAL/hermes"
export HERMES_DURABLE="$DATA_DIR/state/hermes"
# fx has no config-dir override at all — auth, settings and sessions are
# hardcoded to ~/.fx — so the symlink is the only way to keep it off the
# bucket. Session locks and in-flight event writes need local POSIX semantics;
# closed checkpoints carry their durable state to the bucket.
export FX_LIVE="$AM_LOCAL/fx-home"
export FX_DURABLE="$DATA_DIR/state/fx"
# Antigravity CLI has no config-dir override and writes ~/.gemini/antigravity-cli
# and ~/.gemini/config, SQLite included. Both are linked into one local tree
# that agent-state.sh checkpoints.
export ANTIGRAVITY_LIVE="$AM_LOCAL/antigravity-home"
export ANTIGRAVITY_DURABLE="$DATA_DIR/state/antigravity"

mkdir -p "$CODEX_HOME" "$CODEX_DURABLE/sessions" "$CODEX_DURABLE/db-backups" \
  "$CLAUDE_CONFIG_DIR" "$CLAUDE_DURABLE" \
  "$PI_CODING_AGENT_DIR" "$PI_DURABLE" "$OPENCLAW_STATE_DIR" "$OPENCLAW_DURABLE" "$OPENCODE_LIVE" \
  "$OPENCODE_DURABLE" "$HERMES_LIVE" "$HERMES_DURABLE" "$FX_LIVE" "$FX_DURABLE" \
  "$ANTIGRAVITY_LIVE/antigravity-cli" "$ANTIGRAVITY_LIVE/config" "$ANTIGRAVITY_DURABLE"

# Heal the old Codex layout on hot/dev restarts. Only unlink the known local
# sessions symlink; never recursively remove its durable target.
[ -L "$CODEX_HOME/sessions" ] && rm "$CODEX_HOME/sessions"
mkdir -p "$CODEX_HOME/sessions"

# Quarantine SQLite remnants from the old Codex bucket layout. Codex SQLite is
# disposable cache state; transcripts and user history are checkpointed.
mkdir -p "$CODEX_DURABLE/db-backups/am-quarantine"
for f in "$CODEX_DURABLE"/logs_2.sqlite* "$CODEX_DURABLE"/goals_1.sqlite* "$CODEX_DURABLE"/memories_1.sqlite*; do
  [ -e "$f" ] || [ -L "$f" ] && mv "$f" "$CODEX_DURABLE/db-backups/am-quarantine/" 2>/dev/null || true
done

LEGACY_HOME="${AM_DURABLE_HOME:-$HOME}"
# Every rsync writing onto $DATA_DIR keeps its temporaries on local disk with
# --delay-updates: the bucket mount refuses `._*` names (EACCES), which rsync's
# default `.<name>.XXXXXX` temporary hits for any `_`-prefixed file (such as
# `__init__.py`), and --delay-updates keeps the cross-FS rename atomic via
# `.~tmp~` (matching scripts/agent-state.sh).
migrate_rsync() {
  mkdir -p "$AM_LOCAL" || return 1
  _mtmp=$(mktemp -d "$AM_LOCAL/entrypoint-migrate.XXXXXX") || return 1
  if rsync --exclude '.~tmp~/' --exclude '**/.~tmp~/***' \
    -a --update --delay-updates --temp-dir="$_mtmp" "$@"; then
    _mrc=0
  else
    _mrc=$?
  fi
  rm -rf "$_mtmp"
  return "$_mrc"
}

# OpenClaw rejects a symlinked HOME/state path; migrate any state from the
# earlier layouts into its durable checkpoint before restore.
[ -L "$LEGACY_HOME/.openclaw" ] && rm "$LEGACY_HOME/.openclaw"
[ -L "$HOME/.openclaw" ] && rm "$HOME/.openclaw"
for legacy in "$LEGACY_HOME/.openclaw.pre-symlink" "$LEGACY_HOME/.openclaw" \
  "$HOME/.openclaw.pre-symlink" "$HOME/.openclaw"; do
  if [ -d "$legacy" ] && [ ! -L "$legacy" ]; then
    if ! migrate_rsync "$legacy/" "$OPENCLAW_DURABLE/"; then
      echo "ERROR: could not migrate OpenClaw state from $legacy" >&2
      exit 1
    fi
  fi
  [ "$LEGACY_HOME" = "$HOME" ] && [ "$legacy" = "$LEGACY_HOME/.openclaw" ] && break
done

# opencode, Hermes, fx and Antigravity expect their state at paths under HOME.
# Live HOME is local POSIX disk, while LEGACY_HOME ($AM_DURABLE_HOME when set)
# may still hold real directories from earlier versions or after hf-mount
# dropped a symlink. Real directories are migrated into *_DURABLE and retained
# as .pre-agent-state rollback copies; agy's databases move through SQLite's
# backup (rows still in a WAL come along) and leave locks, logs and binaries
# behind. All five symlinks live inside local $HOME — zero symlinks are needed
# or trusted on $DATA_DIR/home.
AGENT_STATE_SCRIPT="${AGENT_STATE_SCRIPT:-/app/scripts/agent-state.sh}"
export AGENT_STATE_SCRIPT
OPENCODE_LINK="$HOME/.local/share/opencode"
HERMES_LINK="$HOME/.hermes"
FX_LINK="$HOME/.fx"
AGY_LINK="$HOME/.gemini/antigravity-cli"
AGY_CONFIG_LINK="$HOME/.gemini/config"
migrate_tree() {
  case "$1" in
    */.gemini/antigravity-cli|*/.gemini/config) sh "$AGENT_STATE_SCRIPT" migrate-antigravity "$1" ;;
    *) migrate_rsync "$1/" "$2/" ;;
  esac
}
for home_root in "$LEGACY_HOME" "$HOME"; do
  for pair in ".local/share/opencode|$OPENCODE_DURABLE" ".hermes|$HERMES_DURABLE" \
    ".fx|$FX_DURABLE" ".gemini/antigravity-cli|$ANTIGRAVITY_DURABLE/antigravity-cli" \
    ".gemini/config|$ANTIGRAVITY_DURABLE/config"; do
    rel="${pair%%|*}"; dur="${pair##*|}"
    lnk="$home_root/$rel"
    if [ -e "$lnk" ] && [ ! -L "$lnk" ]; then
      if ! migrate_tree "$lnk" "$dur"; then
        echo "ERROR: could not migrate agent state from $lnk" >&2
        exit 1
      fi
      backup="$lnk.pre-agent-state"
      if [ -e "$backup" ] || [ -L "$backup" ]; then
        backup="$backup.$(date -u +%Y%m%dT%H%M%SZ).$$"
      fi
      if ! mv "$lnk" "$backup"; then
        echo "ERROR: could not retain rollback copy at $backup" >&2
        exit 1
      fi
    elif [ "$home_root" != "$HOME" ] && [ -L "$lnk" ]; then
      rm -f "$lnk" 2>/dev/null || true
    fi
  done
  [ "$LEGACY_HOME" = "$HOME" ] && break
done
mkdir -p "$(dirname "$OPENCODE_LINK")" "$HOME/.gemini"
ln -sfn "$OPENCODE_LIVE" "$OPENCODE_LINK"
ln -sfn "$HERMES_LIVE" "$HERMES_LINK"
ln -sfn "$FX_LIVE" "$FX_LINK"
ln -sfn "$ANTIGRAVITY_LIVE/antigravity-cli" "$AGY_LINK"
ln -sfn "$ANTIGRAVITY_LIVE/config" "$AGY_CONFIG_LINK"

boot "migrations done in $(boot_elapsed "$PHASE_T0")"

# Restore after all one-time migrations have populated the durable side. On a
# hot/dev restart, --update preserves newer local state.
PHASE_T0=$(date +%s)
boot "restoring agent state from $DATA_DIR/state…"
if ! AGENT_STATE_FROM_ENTRYPOINT=1 sh "$AGENT_STATE_SCRIPT" restore; then
  echo "ERROR: agent-state restore was incomplete; refusing to start agents against partial state" >&2
  exit 1
fi
boot "agent state restored in $(boot_elapsed "$PHASE_T0")"

# Repoint managed-skills ownership records from legacy durable HOME to live
# local HOME once restore_home has populated $HOME/.agents/skills.
SKILLS_MANIFEST="$DATA_DIR/state/skills/skills-v1.json"
if [ "$AM_DURABLE_HOME" != "$HOME" ] && [ -s "$SKILLS_MANIFEST" ] && command -v jq >/dev/null 2>&1; then
  mkdir -p "$HOME/.agents/skills"
  _old_skills="$(realpath -m "$AM_DURABLE_HOME/.agents/skills" 2>/dev/null || echo "$AM_DURABLE_HOME/.agents/skills")"
  _new_skills="$(realpath -m "$HOME/.agents/skills" 2>/dev/null || echo "$HOME/.agents/skills")"
  if [ "$_old_skills" != "$_new_skills" ] && grep -Fq "$_old_skills" "$SKILLS_MANIFEST" 2>/dev/null; then
    if jq --arg old "$_old_skills" --arg new "$_new_skills" '
      if (.skills | type) == "object" then
        .skills |= with_entries(
          .value as $r |
          if ($r.targets | type) == "array" and ($r.id | type) == "string" then
            .value.targets = (
              $r.targets
              | map(if .root == $old then .root = $new | .path = ($new + "/" + $r.id + "/SKILL.md") else . end)
              | unique_by(.root)
            )
          else . end
        )
      else . end
    ' "$SKILLS_MANIFEST" > "$SKILLS_MANIFEST.am-tmp.$$" 2>/dev/null && [ -s "$SKILLS_MANIFEST.am-tmp.$$" ]; then
      mv -f "$SKILLS_MANIFEST.am-tmp.$$" "$SKILLS_MANIFEST"
    else
      rm -f "$SKILLS_MANIFEST.am-tmp.$$"
    fi
  fi
fi
# Prune retired Gemini CLI skill destination from pre-upgrade manifests so
# existing skills stay editable and environment.md regenerates on boot.
if [ -s "$SKILLS_MANIFEST" ] && command -v jq >/dev/null 2>&1; then
  _retired_gemini_skills="$(realpath -m "$AM_LOCAL/agent-state/gemini-home/.agents/skills" 2>/dev/null || echo "$AM_LOCAL/agent-state/gemini-home/.agents/skills")"
  if grep -Fq "$_retired_gemini_skills" "$SKILLS_MANIFEST" 2>/dev/null; then
    if jq --arg retired "$_retired_gemini_skills" '
      if (.skills | type) == "object" then
        .skills |= with_entries(
          .value as $r |
          if ($r.targets | type) == "array" then
            .value.targets = ($r.targets | map(select(.root != $retired)))
          else . end
        )
      else . end
    ' "$SKILLS_MANIFEST" > "$SKILLS_MANIFEST.am-tmp.$$" 2>/dev/null && [ -s "$SKILLS_MANIFEST.am-tmp.$$" ]; then
      mv -f "$SKILLS_MANIFEST.am-tmp.$$" "$SKILLS_MANIFEST"
    else
      rm -f "$SKILLS_MANIFEST.am-tmp.$$"
    fi
  fi
fi

# Junk an older version checkpointed (Codex tmp/plugin cache, Claude's
# skills/synced/ cache, old Claude config backups) is excluded from every restore
# now, but still costs bucket space and listing time. Remove it in the
# background: the app does not wait for it, and it deletes only paths no restore
# reads and no checkpoint writes.
# In its own process group (setsid), so stop_prune below can stop it and its
# rm workers together; -w keeps $! meaningful even if setsid has to fork.
AGENT_STATE_LOG_PREFIX='[boot] ' setsid -w sh "$AGENT_STATE_SCRIPT" prune &
PRUNE_PID=$!

# Small comforts in OpenClaw's private HOME (harmless if missing).
cp "$HOME/.gitconfig" "$OPENCLAW_HOME/.gitconfig" 2>/dev/null || true
# Keep Hugging Face Hub model/dataset downloads off the container's ephemeral
# local disk (critical once live HOME moves off /data/home), and carry over any
# saved `hf auth login` token files from the legacy /data/home/.cache path.
export HF_HOME="${HF_HOME:-$DATA_DIR/cache/huggingface}"
mkdir -p "$HF_HOME" 2>/dev/null || true
for _hf_tok in token stored_tokens; do
  if [ -f "$DATA_DIR/home/.cache/huggingface/$_hf_tok" ] && [ ! -e "$HF_HOME/$_hf_tok" ]; then
    cp -p "$DATA_DIR/home/.cache/huggingface/$_hf_tok" "$HF_HOME/$_hf_tok" 2>/dev/null || true
  fi
done
export PIP_CACHE_DIR="$AM_LOCAL/pip-cache"
export PYTHONPYCACHEPREFIX="$AM_LOCAL/pycache"
export PYTHONUSERBASE="$AM_LOCAL/py"          # pip install --user → local, fast
export NPM_CONFIG_PREFIX="$AM_LOCAL/npm"       # npm install -g → local, no root needed
export PATH="$AM_LOCAL/py/bin:$AM_LOCAL/npm/bin:$AM_LOCAL/bin:$HOME/.local/bin:$PATH"

# Durable, user-editable setup script. Runs on EVERY start (keep it idempotent);
# seed a template on first boot.
if [ ! -f "$DATA_DIR/install.sh" ]; then
  cat > "$DATA_DIR/install.sh" <<'EOF'
#!/bin/sh
# Runs at Space startup on the fast LOCAL disk (not the /data bucket). Re-runs on
# every restart, so keep it idempotent. Log: /data/install.log
#
# Platform-provided vars: $AM_LOCAL (fast ephemeral root for tools/envs/caches),
# $UV_CACHE_DIR, $PIP_CACHE_DIR.
#
# Examples --------------------------------------------------------------------
# CLI tools (land on PATH, local + fast):
#   uv tool install ruff
#   pip install --user httpie
#   npm install -g prettier
#
# A project's Python env — build it on LOCAL disk from the workspace lockfile
# (never a .venv on the bucket). pyproject.toml/uv.lock stay in the workspace:
#   UV_PROJECT_ENVIRONMENT="$AM_LOCAL/envs/myproj" \
#     sh -c 'cd /data/workspaces/myproj && uv sync'
# -----------------------------------------------------------------------------
EOF
fi
# Run it BLOCKING so custom tools/envs are ready before any session starts —
# but bounded: a hung install (e.g. curl to a dead host) must not brick the
# Space with no UI to fix it. Log to a file and echo to the Space logs; capture
# the real exit code; continue regardless.
INSTALL_TIMEOUT="${INSTALL_TIMEOUT:-600}"
PHASE_T0=$(date +%s)
boot "running $DATA_DIR/install.sh (blocking, ${INSTALL_TIMEOUT}s limit)…"
timeout "$INSTALL_TIMEOUT" sh "$DATA_DIR/install.sh" > "$DATA_DIR/install.log" 2>&1
INSTALL_CODE=$?
cat "$DATA_DIR/install.log"
if [ "$INSTALL_CODE" -eq 0 ]; then
  echo "[install.sh OK]"
elif [ "$INSTALL_CODE" -eq 124 ]; then
  echo "[install.sh TIMED OUT after ${INSTALL_TIMEOUT}s — starting anyway; fix it via the Files browser, see $DATA_DIR/install.log]"
else
  echo "[install.sh FAILED (exit $INSTALL_CODE) — starting anyway; fix it via the Files browser, see $DATA_DIR/install.log]"
fi
echo "[install.sh finished $(date -u) exit=$INSTALL_CODE]" >> "$DATA_DIR/install.log"
boot "install.sh finished in $(boot_elapsed "$PHASE_T0") (exit $INSTALL_CODE)"
boot "starting the app — boot took $(boot_elapsed "$BOOT_T0")"

# Keep PID 1 as a tiny supervisor so normal Space/dev restarts receive a final
# state checkpoint. The timer bounds loss on an ungraceful stop; the child is
# stopped before the final checkpoint so SQLite and transcript state is quiet.
AGENT_STATE_CHECKPOINT_SECONDS="${AGENT_STATE_CHECKPOINT_SECONDS:-15}"
# AM_CLAUDE_MODEL_PROBE=1: this server may start the signed-in Claude Code
# (safe mode, nothing sent) to read its /model picker for the create form's
# model list. Only this server: sessions don't inherit it. A Space variable
# AM_CLAUDE_MODEL_PROBE=0 turns it off (the form then offers the aliases).
# Both launches below (supervised for dev preview, plain otherwise) set it.
# Dev preview (AM_DEV_PREVIEW=1, dev Spaces only — see docs/dev-preview.md): the
# app can repoint /app/current (behind /app/server, scripts, public and
# session.bashrc) at a PR build and then exit 75 to be restarted into it, without restarting the
# container. A previewed build that exits, hangs or never comes up is rolled
# back to the image's own copy (see preview_health_watch), so a broken PR
# cannot take the Space down.
# Without the variable this is exactly the plain `node … &` it always was.
# The image's own code, not the previewed build's: whatever a PR does to its
# copy of the switcher, this loop is what decides whether it keeps running.
# A previewed build (/app/current not pointing at the image) is rolled back to
# the image when it exits for any reason but 75, when it does not answer
# /api/health within AM_DEV_PREVIEW_START_DEADLINE seconds, or when it stops
# answering for AM_DEV_PREVIEW_HEALTH_FAILS checks in a row.
preview_health_watch() {
  _pid=$1; _t0=$(date +%s); _up=0; _fails=0
  _deadline=${AM_DEV_PREVIEW_START_DEADLINE:-180}
  _every=${AM_DEV_PREVIEW_HEALTH_EVERY:-10}
  _max=${AM_DEV_PREVIEW_HEALTH_FAILS:-12}
  while kill -0 "$_pid" 2>/dev/null; do
    sleep "$_every"
    kill -0 "$_pid" 2>/dev/null || return 0
    if curl -fsS -m 5 -o /dev/null "http://127.0.0.1:${PORT:-7860}/api/health" 2>/dev/null; then
      _up=1; _fails=0
    else
      _fails=$((_fails + 1))
    fi
    _why=""
    if [ "$_up" -eq 0 ] && [ $(( $(date +%s) - _t0 )) -ge "$_deadline" ]; then
      _why="did not answer /api/health within ${_deadline}s"
    elif [ "$_up" -eq 1 ] && [ "$_fails" -ge "$_max" ]; then
      _why="stopped answering /api/health ($_fails checks in a row)"
    fi
    if [ -n "$_why" ]; then
      mkdir -p "$AM_LOCAL/dev-preview"
      echo "$_why" > "$AM_LOCAL/dev-preview/health-failed"
      echo "[dev-preview] previewed build $_why; stopping it"
      kill -TERM "$_pid" 2>/dev/null
      sleep 15
      kill -KILL "$_pid" 2>/dev/null
      return 0
    fi
  done
}
# Repoint /app/current at the image and leave the marker the image's server
# reports on its next start. Returns non-zero if the link cannot be changed.
preview_rollback() {  # $1 = why, $2 = the build being left
  mkdir -p "$AM_LOCAL/dev-preview"
  ln -sfn /app/.image /app/.current.rollback && mv -Tf /app/.current.rollback /app/current || return 1
  echo "$1 from $2" > "$AM_LOCAL/dev-preview/crashed"
}
supervise_app() {
  child=""; watch=""
  trap 'kill "$watch" 2>/dev/null; kill -TERM "$child" 2>/dev/null; wait "$child"; exit $?' TERM INT HUP
  while :; do
    rm -f "$AM_LOCAL/dev-preview/health-failed"
    # /app/current is the one link a switch repoints (server/src/dev-preview.js).
    target="$(readlink /app/current 2>/dev/null || true)"
    if [ -n "$target" ] && [ "$target" != /app/.image ]; then
      # Before EVERY launch of a previewed build (first start, a relaunch after
      # exit 75, after a crash elsewhere), ask GitHub again with the IMAGE's
      # checker, not the build's own copy: still open, still on the repo, still
      # the SHA it was built from, author still a writer. Anything unconfirmed,
      # including the check itself failing, means the image runs instead.
      why="$(timeout 90 node /app/.image/server/src/dev-preview-check.js "$target" 2>&1)"
      ok=$?
      if [ "$ok" -ne 0 ]; then
        why="refused at launch: $(printf '%s' "${why:-the check could not run (exit $ok)}" | tr '\n' ' ' | cut -c1-400)"
        echo "[dev-preview] $why; not starting $target, rolling back to the image"
        if ! preview_rollback "$why" "$target"; then
          echo "ERROR: [dev-preview] could not roll back to the image; stopping rather than run $target" >&2
          exit 1
        fi
        continue
      fi
    fi
    AM_CLAUDE_MODEL_PROBE="${AM_CLAUDE_MODEL_PROBE:-1}" node /app/server/src/index.js &
    child=$!
    watch=""
    if [ -n "$target" ] && [ "$target" != /app/.image ]; then
      preview_health_watch "$child" &
      watch=$!
    fi
    wait "$child"
    code=$?
    [ -n "$watch" ] && { kill "$watch" 2>/dev/null; wait "$watch" 2>/dev/null; }
    if [ "$code" -eq 75 ] && [ ! -f "$AM_LOCAL/dev-preview/health-failed" ]; then
      echo "[dev-preview] server asked for a restart; starting it again"
      continue
    fi
    if [ -n "$target" ] && [ "$target" != /app/.image ]; then
      why="exit $code"
      [ -f "$AM_LOCAL/dev-preview/health-failed" ] && why="$(cat "$AM_LOCAL/dev-preview/health-failed")"
      echo "[dev-preview] previewed build stopped ($why); rolling back to the image"
      if ! preview_rollback "$why" "$target"; then
        # Relaunching would start the same build again, forever. Stop instead:
        # the container restarts from the image, where /app is the image.
        echo "ERROR: [dev-preview] could not roll back to the image; exiting" >&2
        [ "$code" -eq 0 ] && code=1
        exit "$code"
      fi
      continue
    fi
    exit "$code"
  done
}
# Once per container, before any server runs: move the image's copies to
# /app/.image and route each path through the one link a switch repoints,
#   /app/current -> /app/.image,  /app/server -> current/server, …
# This cannot be done by the running server: on the container's overlay
# filesystem an image directory cannot be renamed (EXDEV), only copied, and a
# copy-then-delete under a live server would pull files out from under it.
prepare_dev_preview_layout() {
  [ -L /app/current ] && return 0
  mkdir -p /app/.image || return 1
  for p in server scripts public session.bashrc; do
    if [ -e "/app/$p" ] && [ ! -L "/app/$p" ]; then mv "/app/$p" "/app/.image/$p" || return 1; fi
  done
  ln -sfn /app/.image /app/.current.new && mv -Tf /app/.current.new /app/current || return 1
  for p in server scripts public session.bashrc; do
    ln -sfn "current/$p" "/app/.$p.new" && mv -Tf "/app/.$p.new" "/app/$p" || return 1
  done
}
if [ "${AM_DEV_PREVIEW:-}" = "1" ]; then
  PHASE_T0=$(date +%s)
  if prepare_dev_preview_layout; then
    boot "dev preview enabled: /app laid out for in-place switching in $(boot_elapsed "$PHASE_T0"); supervising the app"
    export AM_DEV_PREVIEW_SUPERVISED=1
  else
    # Never boot without /app/server. Whatever was moved is put back; the
    # app starts unsupervised, which disables switching (it says so).
    echo "ERROR: dev preview could not lay out /app; switching is disabled" >&2
    for p in server scripts public session.bashrc; do
      [ -L "/app/$p" ] && rm -f "/app/$p"
      [ -e "/app/$p" ] || { [ -e "/app/.image/$p" ] && mv "/app/.image/$p" "/app/$p"; }
    done
    rm -f /app/current
  fi
  supervise_app &
else
  AM_CLAUDE_MODEL_PROBE="${AM_CLAUDE_MODEL_PROBE:-1}" node /app/server/src/index.js &
fi
APP_PID=$!

checkpoint_loop() {
  while kill -0 "$APP_PID" 2>/dev/null; do
    sleep "$AGENT_STATE_CHECKPOINT_SECONDS"
    kill -0 "$APP_PID" 2>/dev/null || break
    sh "$AGENT_STATE_SCRIPT" checkpoint \
      || echo "WARN: periodic agent-state checkpoint failed"
  done
}
checkpoint_loop &
CHECKPOINT_PID=$!

# The prune holds the checkpoint lock a batch at a time; stop it (and wait
# for it) before the final checkpoint rather than racing it at shutdown.
stop_prune() {
  kill -0 "$PRUNE_PID" 2>/dev/null || return 0
  sh "$AGENT_STATE_SCRIPT" stop-prune
  kill -TERM "$PRUNE_PID" 2>/dev/null
  wait "$PRUNE_PID" 2>/dev/null
}

finish() {
  code="${1:-0}"
  kill "$CHECKPOINT_PID" 2>/dev/null || true
  wait "$CHECKPOINT_PID" 2>/dev/null || true
  stop_prune
  # A timer checkpoint may still be finishing after its loop shell is stopped.
  # checkpoint-final waits for that lock, then captures the quiet post-Node
  # state instead of silently treating a busy lock as success.
  sh "$AGENT_STATE_SCRIPT" checkpoint-final \
    || echo "WARN: final agent-state checkpoint failed"
  exit "$code"
}

shutdown() {
  trap - TERM INT HUP
  kill -TERM "$APP_PID" 2>/dev/null || true
  wait "$APP_PID" 2>/dev/null
  code=$?
  finish "$code"
}
trap shutdown TERM INT HUP

wait "$APP_PID"
APP_CODE=$?
finish "$APP_CODE"
