#!/bin/bash
# tagave source deploy: app container (api+web) and/or the worker host.
# Superseded by the standard install (install-tagave.sh) and the in-app
# updater; kept for hosts that still deploy from a checkout.
# Usage: scripts/deploy.sh [app|workers|all]   (default: all)
#
# Serialised: one deploy at a time per machine (local lock) AND per target
# (remote lock), so two sessions cannot interleave rsync/build/restart.
# Refuses a dirty working tree — a deploy ships exactly one commit, and the
# target records which one (DEPLOYED file) so the next deployer can tell.
#
# Targets come from .deploy.env (gitignored; see .deploy.env.example).
set -euo pipefail
cd "$(dirname "$0")/.."
WHAT=${1:-all}
[ -f .deploy.env ] || { echo "missing .deploy.env (copy .deploy.env.example)"; exit 2; }
# shellcheck disable=SC1091
source .deploy.env
: "${APP_HOST:?}" "${APP_DIR:?}" "${WORKER_HOST:?}" "${WORKER_DIR:?}" "${WORKER_NODE_BIN:?}"

# Worker restart on the worker host (pidfile launchers ~/tagave-worker.sh and
# ~/tagave-identify.sh; a host set up before 0.9 has them as ~/liner-*.sh,
# which the restart still finds). A graceful stop can overrun when a job is wedged on a
# provider call — the old generation then outlives its replacement as a ghost
# that still holds a DB connection (seen 2026-09-08). So: TERM, wait up to
# 30 s, KILL; then sweep any worker process no pidfile points at; then start.
# .deploy.env may still set WORKER_RESTART_CMD to override this entirely.
WORKER_RESTART_DEFAULT='
pre=tagave; [ -e ~/tagave-worker.sh ] || [ ! -e ~/liner-worker.sh ] || pre=liner
for p in $pre-worker $pre-identify; do
  pid=$(cat ~/$p.pid 2>/dev/null) || continue
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || continue
  kill -TERM "$pid"
  for i in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
  if kill -0 "$pid" 2>/dev/null; then echo "$p: graceful stop overran 30s, killing $pid"; kill -9 "$pid"; sleep 1; fi
done
for pid in $(ps -eo pid,args | awk "/[n]ode packages\/worker\/dist\/index.js/ {print \$1}"); do echo "killing ghost worker $pid"; kill -9 "$pid"; done
sleep 1
nohup ~/$pre-worker.sh > ~/$pre-worker.log 2>&1 & echo $! > ~/$pre-worker.pid
nohup ~/$pre-identify.sh > ~/$pre-identify.log 2>&1 & echo $! > ~/$pre-identify.pid
# "alive after 8 s" is not "booted": a worker that dies while creating its
# queues (pg-boss rejected a 24 h expiry, 2026-09-08) was reported alive.
# Wait for each process to log "worker ready", up to 90 s, and fail the
# deploy if one exits or never gets there.
failed=0
for p in $pre-worker $pre-identify; do
  pid=$(cat ~/$p.pid); started=$(date +%s); state=""
  for i in $(seq 1 90); do
    if ! kill -0 "$pid" 2>/dev/null; then state="DEAD"; break; fi
    if grep -q "\"msg\":\"worker ready\"" ~/$p.log 2>/dev/null; then state="ready in $(( $(date +%s) - started )) s"; break; fi
    sleep 1
  done
  [ -n "$state" ] || state="NOT READY after 90 s"
  echo "$p: $state"
  case "$state" in ready*) ;; *) failed=1; echo "--- last lines of ~/$p.log"; tail -n 5 ~/$p.log | cut -c1-300 ;; esac
done
echo -n "worker processes: "; ps -eo args | grep -c "[n]ode packages/worker/dist/index.js"
[ "$failed" = 0 ] || { echo "WORKER DEPLOY FAILED: a worker did not boot"; exit 7; }
'
# WORKER_SUPERVISOR=systemd (in .deploy.env) restarts the systemd units from
# deploy/systemd/ instead, once the owner has installed them on the worker
# host (the units' header lists the steps; this script never installs them).
# Same readiness rule: each unit must log "worker ready" within 90 s.
WORKER_RESTART_SYSTEMD='
units="tagave-worker-files tagave-worker-identify"
for u in $units; do systemctl cat "$u" >/dev/null 2>&1 || { echo "WORKER DEPLOY FAILED: unit $u is not installed (deploy/systemd/)"; exit 7; }; done
since=$(date "+%Y-%m-%d %H:%M:%S")
sudo -n systemctl restart $units || { echo "WORKER DEPLOY FAILED: systemctl restart needs passwordless sudo for $units"; exit 7; }
failed=0
for u in $units; do
  state=""
  for i in $(seq 1 90); do
    if ! systemctl is-active --quiet "$u"; then state="NOT ACTIVE ($(systemctl is-active "$u"))"; fi
    if journalctl -u "$u" --since "$since" -o cat 2>/dev/null | grep -q "\"msg\":\"worker ready\""; then state="ready in $i s"; break; fi
    sleep 1
  done
  [ -n "$state" ] || state="NOT READY after 90 s"
  echo "$u: $state"
  case "$state" in ready*) ;; *) failed=1; echo "--- last lines of journalctl -u $u"; journalctl -u "$u" --since "$since" -n 5 -o cat | cut -c1-300 ;; esac
done
[ "$failed" = 0 ] || { echo "WORKER DEPLOY FAILED: a worker did not boot"; exit 7; }
'
case "${WORKER_SUPERVISOR:-pidfile}" in
  systemd) WORKER_RESTART_DEFAULT="$WORKER_RESTART_SYSTEMD" ;;
  pidfile) ;;
  *) echo "WORKER_SUPERVISOR must be pidfile or systemd (got '${WORKER_SUPERVISOR}')"; exit 2 ;;
esac
WORKER_RESTART_CMD="${WORKER_RESTART_CMD:-$WORKER_RESTART_DEFAULT}"

COMMIT=$(git rev-parse --short HEAD)
SRC_DIR=$(pwd)
if [ -n "$(git status --porcelain)" ]; then
  if [ "${DEPLOY_FROM_HEAD:-0}" = "1" ]; then
    # Two sessions share this checkout: ship exactly HEAD, never the other
    # session's work in progress. Export the commit and rsync from the export.
    SRC_DIR=$(mktemp -d /tmp/tagave-deploy-src.XXXXXX)
    git archive HEAD | tar -x -C "$SRC_DIR"
    echo "working tree is dirty; DEPLOY_FROM_HEAD=1 → deploying commit $COMMIT from an export (uncommitted files ignored):"
    git status --short | sed 's/^/    ignored: /'
  else
    echo "working tree is dirty — commit first, or DEPLOY_FROM_HEAD=1 to ship exactly HEAD:"; git status --short; exit 3
  fi
fi
cd "$SRC_DIR"
EXPORT_DIR=""; case "$SRC_DIR" in /tmp/tagave-deploy-src.*) EXPORT_DIR="$SRC_DIR" ;; esac

# The release version the app and workers report (Settings › Updates compares
# it with the latest release). Read from the root package.json of what ships;
# without it the image fell back to its 0.1.0 default.
VERSION=$(sed -n 's/^  "version": *"\([^"]*\)".*/\1/p' package.json | head -n 1)
case "$VERSION" in
  [0-9]*.[0-9]*.[0-9]*) ;;
  *) echo "cannot read the version from package.json (got '$VERSION')"; exit 2 ;;
esac

# Local lock (mkdir is atomic on APFS; macOS has no flock binary).
LOCK=/tmp/tagave-deploy.lock
if ! mkdir "$LOCK" 2>/dev/null; then
  echo "another deploy is running (lock $LOCK, owner: $(cat "$LOCK/owner" 2>/dev/null)); wait or remove a stale lock"; exit 4
fi
echo "$$ $(date +%FT%T) $USER" > "$LOCK/owner"
REMOTE_LOCKED_HOST=""
cleanup() {
  [ -n "$REMOTE_LOCKED_HOST" ] && ssh "$REMOTE_LOCKED_HOST" 'rm -rf /tmp/tagave-deploy.lock' 2>/dev/null || true
  rm -rf "$LOCK"
  [ -n "${EXPORT_DIR:-}" ] && rm -rf "$EXPORT_DIR"
  return 0
}
trap cleanup EXIT

remote_lock() {  # $1 host
  ssh -o BatchMode=yes -o ConnectTimeout=10 "$1" true 2>/dev/null \
    || { echo "ssh to $1 failed — key agent locked or host down; nothing deployed there"; exit 6; }
  ssh "$1" 'mkdir /tmp/tagave-deploy.lock 2>/dev/null && echo "'"$COMMIT $(date +%FT%T)"'" > /tmp/tagave-deploy.lock/owner' \
    || { echo "remote deploy lock held on $1: $(ssh "$1" cat /tmp/tagave-deploy.lock/owner 2>/dev/null)"; exit 5; }
  REMOTE_LOCKED_HOST="$1"
}
remote_unlock() { ssh "$1" 'rm -rf /tmp/tagave-deploy.lock' || true; REMOTE_LOCKED_HOST=""; }

EXCLUDES=(--exclude node_modules --exclude .git --exclude '*.tsbuildinfo' --exclude 'packages/*/dist' --exclude '.deploy.env')

deploy_app() {
  echo "== app → $APP_HOST ($COMMIT)"
  remote_lock "$APP_HOST"
  # never --delete and never touch the host's own env file
  rsync -az "${EXCLUDES[@]}" --exclude '.env' ./ "$APP_HOST:$APP_DIR/"
  # GIT_SHA/BUILT_AT/TAGAVE_BUILD_VERSION become build args → TAGAVE_GIT_SHA,
  # TAGAVE_BUILT_AT and TAGAVE_BUILD_VERSION in the image, which /version and
  # Settings › Updates report (XO-313).
  ssh "$APP_HOST" "set -euo pipefail; cd $APP_DIR && GIT_SHA=$COMMIT BUILT_AT=$(date -u +%FT%TZ) TAGAVE_BUILD_VERSION=$VERSION docker compose -f docker-compose.prod.yml build app 2>&1 | tail -3 && docker compose -f docker-compose.prod.yml up -d app && echo $COMMIT > DEPLOYED"
  ssh "$APP_HOST" "set -euo pipefail; cd $APP_DIR && docker compose -f docker-compose.prod.yml logs --tail=20 app | grep -E 'applying|Database initialized|Server running|rror' || true"
  echo "== health"; curl -fsS --max-time 10 --retry 15 --retry-delay 2 --retry-all-errors "$APP_HEALTH_URL" && echo
  remote_unlock "$APP_HOST"
}

deploy_workers() {
  echo "== workers → $WORKER_HOST ($COMMIT)"
  remote_lock "$WORKER_HOST"
  # tagwriter-py is the mutagen sidecar the worker spawns from
  # packages/tagwriter-py (its .venv is host-local, never shipped)
  rsync -az "${EXCLUDES[@]}" --exclude dist --exclude .venv packages/shared packages/core packages/db packages/auth packages/worker packages/doctor packages/tagwriter-py "$WORKER_HOST:$WORKER_DIR/packages/"
  rsync -az package.json pnpm-workspace.yaml tsconfig.base.json pnpm-lock.yaml "$WORKER_HOST:$WORKER_DIR/"
  # every manifest must be present for the frozen lockfile to validate, even
  # for packages the worker host never builds (api, web); deps are installed
  # only for the worker-side packages to spare the host's disk
  # -R keeps the paths, creating a new package's folder on the host
  rsync -azR packages/*/package.json "$WORKER_HOST:$WORKER_DIR/"
  ssh "$WORKER_HOST" "set -euo pipefail; export PATH=$WORKER_NODE_BIN:\$PATH; cd $WORKER_DIR && pnpm install --frozen-lockfile --prefer-offline --filter @tagave/shared --filter @tagave/core --filter @tagave/db --filter @tagave/auth --filter @tagave/doctor --filter @tagave/worker 2>&1 | tail -2"
  ssh "$WORKER_HOST" "set -euo pipefail; export PATH=$WORKER_NODE_BIN:\$PATH; cd $WORKER_DIR && find packages -name '*.tsbuildinfo' -delete && pnpm --filter @tagave/shared --filter @tagave/core --filter @tagave/db --filter @tagave/auth --filter @tagave/doctor --filter @tagave/worker build 2>&1 | tail -4 && echo $COMMIT > DEPLOYED"
  # migrations before the workers restart (the app applies them on boot too; this is idempotent)
  # Pass WORKER_DATABASE_URL via stdin into a 0600 temp file so it never appears in process argv.
  printf '%s\n' "$WORKER_DATABASE_URL" | ssh "$WORKER_HOST" "set -euo pipefail; env_tmp=\$(mktemp /tmp/tagave-migrate-env.XXXXXX); trap 'rm -f \"\$env_tmp\"' EXIT; chmod 600 \"\$env_tmp\"; cat > \"\$env_tmp\"; export PATH=$WORKER_NODE_BIN:\$PATH; cd $WORKER_DIR && TAGAVE_DB_URL_FILE=\"\$env_tmp\" node --input-type=module -e 'import { readFileSync } from \"node:fs\"; import { runMigrations } from \"./packages/db/dist/migrations-lib.js\"; await runMigrations(readFileSync(process.env.TAGAVE_DB_URL_FILE, \"utf8\").trim());'"
  # exported for the relaunched workers, which report it in their heartbeat
  ssh "$WORKER_HOST" "set -euo pipefail; export TAGAVE_BUILD_VERSION=$VERSION; $WORKER_RESTART_CMD"
  remote_unlock "$WORKER_HOST"
}

case "$WHAT" in
  app) deploy_app ;;
  workers) deploy_workers ;;
  all) deploy_app; deploy_workers ;;
  *) echo "usage: $0 [app|workers|all]"; exit 2 ;;
esac
echo "== deployed $VERSION @ $COMMIT ($WHAT)"
