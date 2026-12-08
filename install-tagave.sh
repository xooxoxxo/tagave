#!/usr/bin/env bash
#
# tagave installer: sets up tagave from the published container images.
#
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/xooxoxxo/tagave/main/install-tagave.sh)"
#
# Options go after a placeholder word:  bash -c "$(curl ...)" _ --role app
#
# or, from a checkout:  ./install-tagave.sh
#
# Three roles, one per computer:
#
#   all    everything on this computer (the default)
#   app    database, web app and identify worker; the file worker runs on the
#          computer that can see your music (split install, part 1)
#   files  only the file worker, next to your music; it connects to the
#          database on the app computer (split install, part 2)
#
# Every question has a flag, so the installer also runs unattended:
#
#   ./install-tagave.sh --yes --music /srv/music
#   ./install-tagave.sh --yes --role app --advertise-address 192.168.1.10
#   ./install-tagave.sh --yes --role files --from files-worker.env --music /mnt/nas/music
#
# Re-running it is safe: secrets already in .env are kept, never replaced.
# The version is pinned in .env (TAGAVE_VERSION=0.5.0), so a pull never moves
# an install to a new release by surprise. To move it:
#
#   ./install-tagave.sh status              what runs here, and whether a release is out
#   ./install-tagave.sh update              back up, move to the newest release, check health
#   ./install-tagave.sh update --version 0.5.0 --yes
#
# Optional: the in-app updater (Settings > Updates performs the update). It
# holds the Docker socket, so it is off unless asked for:
#
#   ./install-tagave.sh --with-updater ...     at install time
#   ./install-tagave.sh enable-updater         on an existing install
#   ./install-tagave.sh disable-updater        turn it off again
#
# Optional: the player, a bundled Navidrome that plays your albums in tagave
# and serves phone apps (single-computer installs, role all, only):
#
#   ./install-tagave.sh --with-player ...      at install time
#   ./install-tagave.sh enable-player          on an existing install
#   ./install-tagave.sh disable-player         turn it off again
#
# Optional: a Cloudflare Tunnel, so tagave answers at an https address outside
# your home without opening a port (roles all and app):
#
#   ./install-tagave.sh enable-tunnel --public-url https://music.example.com \
#     --tunnel-token-file FILE                   (or type the token when asked)
#   ./install-tagave.sh disable-tunnel         turn it off again
#
# Any module of the release's signed catalogue (the player is one), the same
# way Settings > Modules does it, for installs without the updater:
#
#   ./install-tagave.sh enable-module ID
#   ./install-tagave.sh disable-module ID [--delete-data [--delete-history]]
#
# When a part of an existing install is not running, the same repair as the
# Repair button in Settings > Updates:
#
#   ./install-tagave.sh repair [--wait MINUTES]
#
# Run with --help for every option.

set -euo pipefail

# ---------------------------------------------------------------------------
# Defaults (each can also come from the environment)
# ---------------------------------------------------------------------------

TAGAVE_REPO="${TAGAVE_REPO:-xooxoxxo/tagave}"
# Git ref the compose files come from when the script is piped in. Unset, it
# follows the image version (release 0.2.0 -> tag v0.2.0, edge -> main).
TAGAVE_REF="${TAGAVE_REF:-}"
TAGAVE_REGISTRY="${TAGAVE_REGISTRY:-ghcr.io/xooxoxxo}"
# Where the newest release is looked up (GitHub's releases API; /latest skips
# pre-releases). Tests point it at a file:// folder.
TAGAVE_RELEASES_API="${TAGAVE_RELEASES_API:-https://api.github.com/repos/$TAGAVE_REPO/releases}"

ROLE="${TAGAVE_ROLE:-}"
INSTALL_DIR="${TAGAVE_DIR:-$HOME/tagave}"
MUSIC_DIR="${TAGAVE_MUSIC_DIR:-}"
PORT="${TAGAVE_PORT:-}"
VERSION="${TAGAVE_VERSION:-}"
TIMEZONE="${TAGAVE_TZ:-}"
ADVERTISE_ADDRESS="${TAGAVE_ADVERTISE_ADDRESS:-}"
DB_HOST="${TAGAVE_DB_HOST:-}"
DB_PORT="${TAGAVE_DB_PORT:-}"
DB_BIND="${TAGAVE_DB_BIND:-}"
FROM_FILE="${TAGAVE_FROM:-}"
BEHIND_HTTPS="${TAGAVE_BEHIND_HTTPS:-}"
PUBLIC_URL="${TAGAVE_PUBLIC_URL:-}"
BACKUP_DIR="${TAGAVE_BACKUP_DIR:-}"
WITH_UPDATER="${TAGAVE_WITH_UPDATER:-}"
WITH_PLAYER="${TAGAVE_WITH_PLAYER:-}"
PLAYER_PORT="${TAGAVE_PLAYER_PORT:-}"
MUSIC_WRITABLE="${TAGAVE_MUSIC_WRITABLE:-}"
MUSIC_PARENT=""   # --music-parent: the folder right above the music folder
MUSIC_DIRECT=0    # --music-direct: always mount the music folder itself
ASSUME_YES="${TAGAVE_YES:-0}"
NO_START=0
PLATFORM=""
REPLACE_SECRETS=0
VERSION_FROM_ENV_FILE=0
APP_URL="${TAGAVE_APP_URL:-}"
DRY_RUN=0
COMMAND="install"
MODULE_ID=""
DELETE_DATA=0
DELETE_HISTORY=0
REPAIR=0
REPAIR_WAIT=""
TUNNEL_TOKEN_FILE=""   # --tunnel-token-file: a file holding the tunnel token
KEEP_PLAYER_PORT=0     # --keep-player-port: enable-tunnel leaves the player's port as it is

PROJECT_NAME="tagave"
# The first release whose updater image has "cli.js repair". Bump it if that
# release ships under another number.
FIRST_REPAIR_RELEASE="0.34.0"
REPAIR_TOO_OLD="Repair needs tagave $FIRST_REPAIR_RELEASE or newer. Update first, or run the installer again to start the parts."
REPAIR_SPACE="The repair can't run from a folder whose name has a space. Run the installer again to start the parts."
# The first release whose updater image has "cli.js music-layout", the
# one-time move to the parent music layout. Bump it if that release ships
# under another number.
FIRST_LAYOUT_RELEASE="0.39.0"
COMPOSE_MAIN="compose.yml"
COMPOSE_DB="compose.db-published.yml"
WORKER_ENV_NAME="files-worker.env"
# Where the app reaches the opt-in updater, over the internal compose network.
UPDATER_URL="http://updater:8080"
# Where the app reaches the opt-in player (Navidrome), and the account it uses.
PLAYER_URL="http://player:4533"
PLAYER_USER="admin"
PLAYER_PASSWORD=""
PLAYER_ENCRYPTION_KEY=""
# Where tagave-doctor reaches the opt-in tunnel's (cloudflared's) metrics.
TUNNEL_URL="http://tunnel:2000"

# ---------------------------------------------------------------------------
# Output
# ---------------------------------------------------------------------------

if [ -t 1 ]; then
  C_RED=$'\033[0;31m'; C_GREEN=$'\033[0;32m'; C_YELLOW=$'\033[0;33m'; C_BOLD=$'\033[1m'; C_OFF=$'\033[0m'
else
  C_RED=''; C_GREEN=''; C_YELLOW=''; C_BOLD=''; C_OFF=''
fi

say()     { printf '%s\n' "$*"; }
step()    { printf '\n%s%s%s\n' "$C_BOLD" "$*" "$C_OFF"; }
ok()      { printf '%s  ok%s  %s\n' "$C_GREEN" "$C_OFF" "$*"; }
warn()    { printf '%s  !!%s  %s\n' "$C_YELLOW" "$C_OFF" "$*" >&2; }
# ON_DIE names a function that explains how to undo a half-done update; it is
# set only while update is changing things.
ON_DIE=""
die() {
  printf '%serror:%s %s\n' "$C_RED" "$C_OFF" "$*" >&2
  if [ -n "$ON_DIE" ]; then local handler="$ON_DIE"; ON_DIE=""; "$handler" >&2; fi
  exit 1
}

usage() {
  cat <<'EOF'
Usage: install-tagave.sh [install|update|status|repair|enable-updater|
                          disable-updater|enable-player|disable-player|
                          enable-tunnel|disable-tunnel|
                          enable-module ID|disable-module ID] [options]

  install                  set up or reconfigure tagave here (the default)
  update                   move this install to a new release: back up the
                           database, pin the new version, pull, restart the
                           app and then the workers, wait until healthy, and
                           print how to roll back
  status                   what runs here, its health, and whether a newer
                           release is out
  repair                   start the parts of this install that are not
                           running, the same way the Repair button in
                           Settings > Updates does. Changes no version,
                           setting or data. A re-run of the installer checks
                           this too and asks first.
  enable-updater           add the optional in-app updater to this install, so
                           Settings > Updates can perform an update. It holds
                           the Docker socket (root on this computer); see
                           docs/security.md. Restarts the app.
  disable-updater          remove the in-app updater again
  enable-player            add the optional player to this install: a bundled
                           Navidrome that plays your albums in tagave and
                           serves phone apps. It reads your music read-only and
                           publishes its port on this computer's network.
                           Single-computer installs (role all) only. Restarts
                           the app.
  disable-player           remove the player again (asks before deleting its
                           data; --delete-data and --delete-history as below)
  enable-tunnel            serve tagave outside your home through a Cloudflare
                           Tunnel (cloudflared): no port is opened. Its https
                           address (--public-url) becomes tagave's address;
                           an old https one keeps working. Asks for the
                           tunnel token without showing it, or reads it from
                           --tunnel-token-file. Roles all and app. Restarts
                           the app.
  disable-tunnel           remove the tunnel again; PUBLIC_URL stays, and the
                           token file too unless --delete-data
  enable-module ID         turn on a module of the release's signed catalogue
                           (Settings > Modules lists them): the release's
                           updater image checks the signature, pulls its
                           images by digest, adds its settings, starts it and
                           rolls back if it does not come up healthy
  disable-module ID        turn it off again; its data stays unless
                           --delete-data (or you say yes when asked)

  --role all|app|files     what runs on this computer (default: all)
  --dir PATH               install directory (default: ~/tagave)
  --music PATH             your music folder on this computer (roles all, files)
  --music-writable         mount it writable, so applying a tag plan can write
                           tags (default: read-only; roles all, files)
  --music-parent DIR       mount DIR, the folder right above the music folder,
                           in its place, so tagave starts while the music
                           share is off (default: the folder above a share
                           under /mnt, /media or /srv, when that is safe;
                           writable installs only; roles all, files)
  --music-direct           mount the music folder itself, never the folder
                           above it, on later runs too (until --music-parent;
                           roles all, files)
  --port N                 web app port on this computer (default: 3100)
  --version TAG            release to run, e.g. 0.5.0 (default: the newest
                           release, written to .env as its number)
  --timezone ZONE          e.g. Europe/Berlin (default: this computer's, or UTC)
  --behind-https           the app will sit behind an https reverse proxy
  --with-updater           also run the optional in-app updater (roles all,
                           app); see enable-updater above
  --with-player            also run the optional player (role all only); see
                           enable-player above
  --player-port N          port the player is published on, for phone apps
                           (default: 4533)
  --public-url URL         the address you open tagave at, e.g.
                           https://music.example.com (default: http://THIS
                           COMPUTER'S ADDRESS:PORT). Passkeys are bound to its
                           host name, so use the name you will keep.

  enable-tunnel only:
  --tunnel-token-file FILE the tunnel token from the Cloudflare dashboard, in a
                           file (never on the command line). Without it you
                           are asked, and the token is not shown as you type.
  --keep-player-port       keep publishing the player's port on your network
                           (default: this computer only; phone apps use the
                           public address)

  Split install, database computer (--role app):
  --advertise-address A    address the file worker uses to reach this computer
  --db-port N              port Postgres is published on (default: 5432)
  --db-bind ADDR           local address Postgres listens on (default: the
                           advertise address; 0.0.0.0 means every network)

  Split install, music computer (--role files):
  --from FILE              files-worker.env written by the app computer
  --db-host A              address of the app computer (if not using --from)
  --replace-secrets        let --from replace secrets already in this .env
  --app-url URL            where the app answers, e.g. http://192.168.1.10:3100.
                           update and status on the music computer ask it for
                           the app's version (default: from files-worker.env)

  update only:
  --dry-run                show what the update would do; change nothing

  repair, and a re-run of the installer:
  --repair                 on a re-run, when a part is not running, repair it
                           without asking
  --wait MINUTES           when the music share does not answer, keep waiting
                           for it up to MINUTES (1 to 120)

  disable-module, disable-player and disable-tunnel only:
  --delete-data            also delete the module's data (cannot be undone):
                           its volumes and its rows in tagave's database (for
                           the player: its library, play counts and the
                           Last.fm and ListenBrainz connections; for the
                           tunnel: the token file)
  --delete-history         with --delete-data: also delete the history it
                           recorded in tagave (the player's listens); listens
                           you added yourself stay. Without it they stay.

  --yes, -y                never ask; use flags, environment and defaults
  --no-start               write the configuration and check it, start nothing
  --help, -h               this text

Each option can also be set as an environment variable: TAGAVE_ROLE,
TAGAVE_DIR, TAGAVE_MUSIC_DIR, TAGAVE_PORT, TAGAVE_VERSION, TAGAVE_TZ,
TAGAVE_ADVERTISE_ADDRESS, TAGAVE_DB_HOST, TAGAVE_DB_PORT, TAGAVE_DB_BIND,
TAGAVE_FROM, TAGAVE_APP_URL, TAGAVE_BEHIND_HTTPS=1, TAGAVE_PUBLIC_URL, TAGAVE_BACKUP_DIR,
TAGAVE_WITH_UPDATER=1, TAGAVE_WITH_PLAYER=1, TAGAVE_PLAYER_PORT, TAGAVE_YES=1. TAGAVE_REF picks the git
ref the compose files are downloaded from (default: the release being installed).
EOF
}

# ---------------------------------------------------------------------------
# Arguments
# ---------------------------------------------------------------------------

need_arg() { if [ "$#" -lt 2 ] || [ -z "$2" ]; then die "$1 needs a value (see --help)"; fi; }

case "${1:-}" in
  install|update|status|repair|enable-updater|disable-updater|enable-player|disable-player|enable-tunnel|disable-tunnel) COMMAND="$1"; shift ;;
  enable-module|disable-module)
    COMMAND="$1"
    case "${2:-}" in ''|-*) die "$1 needs the module's id, e.g. $1 player (Settings > Modules lists them)" ;; esac
    MODULE_ID="$2"
    shift 2
    ;;
esac

while [ "$#" -gt 0 ]; do
  case "$1" in
    --role)              need_arg "$@"; ROLE="$2"; shift 2 ;;
    --dir)               need_arg "$@"; INSTALL_DIR="$2"; DIR_GIVEN=1; shift 2 ;;
    --music)             need_arg "$@"; MUSIC_DIR="$2"; shift 2 ;;
    --port)              need_arg "$@"; PORT="$2"; shift 2 ;;
    --version)           need_arg "$@"; VERSION="$2"; shift 2 ;;
    --timezone)          need_arg "$@"; TIMEZONE="$2"; shift 2 ;;
    --advertise-address) need_arg "$@"; ADVERTISE_ADDRESS="$2"; shift 2 ;;
    --db-host)           need_arg "$@"; DB_HOST="$2"; shift 2 ;;
    --db-port)           need_arg "$@"; DB_PORT="$2"; shift 2 ;;
    --db-bind)           need_arg "$@"; DB_BIND="$2"; shift 2 ;;
    --from)              need_arg "$@"; FROM_FILE="$2"; shift 2 ;;
    --app-url)           need_arg "$@"; APP_URL="$2"; shift 2 ;;
    --dry-run)           DRY_RUN=1; shift ;;
    --repair)            REPAIR=1; shift ;;
    --wait)              need_arg "$@"; REPAIR_WAIT="$2"; shift 2 ;;
    --delete-data)       DELETE_DATA=1; shift ;;
    --delete-history|--delete-play-history) DELETE_HISTORY=1; shift ;;
    --behind-https)      BEHIND_HTTPS=1; shift ;;
    --with-updater)      WITH_UPDATER=1; shift ;;
    --with-player)       WITH_PLAYER=1; shift ;;
    --player-port)       need_arg "$@"; PLAYER_PORT="$2"; shift 2 ;;
    --music-writable)    MUSIC_WRITABLE=1; shift ;;
    --music-parent)      need_arg "$@"; MUSIC_PARENT="$2"; shift 2 ;;
    --music-direct)      MUSIC_DIRECT=1; shift ;;
    --public-url)        need_arg "$@"; PUBLIC_URL="$2"; shift 2 ;;
    --tunnel-token-file) need_arg "$@"; TUNNEL_TOKEN_FILE="$2"; shift 2 ;;
    # Never the token itself: the command line ends up in shell history and
    # in every process list. The value is not repeated.
    --tunnel-token|--tunnel-token=*)
      die "the tunnel token never goes on the command line (shell history and process lists keep it). Put it in a file readable only by you and pass --tunnel-token-file FILE, or leave both out and type it when asked." ;;
    --keep-player-port)  KEEP_PLAYER_PORT=1; shift ;;
    --replace-secrets)   REPLACE_SECRETS=1; shift ;;
    --yes|-y)            ASSUME_YES=1; shift ;;
    --no-start)          NO_START=1; shift ;;
    --help|-h)           usage; exit 0 ;;
    -*)                  die "unknown option: ${1%%=*} (see --help)" ;;
    # not repeated: it could be a token typed in the wrong place
    *)                   die "unexpected argument (see --help)" ;;
  esac
done

if [ -n "$MUSIC_PARENT" ] && [ "$MUSIC_DIRECT" = 1 ]; then
  die "--music-parent and --music-direct don't go together; pick one"
fi

if [ -n "$REPAIR_WAIT" ]; then
  case "$REPAIR_WAIT" in
    *[!0-9]*) die "--wait takes minutes from 1 to 120, not '$REPAIR_WAIT'" ;;
  esac
  [ "${#REPAIR_WAIT}" -le 3 ] && [ "$REPAIR_WAIT" -ge 1 ] && [ "$REPAIR_WAIT" -le 120 ] \
    || die "--wait takes minutes from 1 to 120, not '$REPAIR_WAIT'"
  REPAIR_WAIT=$((10#$REPAIR_WAIT))
fi

# The copy the installer keeps in the install folder works on that folder
# when neither --dir nor TAGAVE_DIR names another one, so
# "./install-tagave.sh status" also works in an install made with --dir.
if [ -z "${TAGAVE_DIR:-}" ] && [ "${DIR_GIVEN:-0}" != 1 ] \
   && [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  self_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [ -f "$self_dir/.env" ] && [ -f "$self_dir/$COMPOSE_MAIN" ]; then
    INSTALL_DIR="$self_dir"
  fi
  unset self_dir
fi

# Questions go to the terminal even when the script itself arrives on stdin
# (curl ... | bash). Without a terminal, or with --yes, nothing is asked.
TTY=""
if [ "$ASSUME_YES" != "1" ] && { : </dev/tty; } 2>/dev/null; then
  TTY=/dev/tty
fi

# ask VAR "Question" default — sets VAR unless it already has a value.
ask() {
  local var="$1" question="$2" default="${3:-}" answer=""
  if [ -n "${!var}" ]; then return 0; fi
  if [ -n "$TTY" ]; then
    if [ -n "$default" ]; then
      printf '%s [%s]: ' "$question" "$default" >"$TTY"
    else
      printf '%s: ' "$question" >"$TTY"
    fi
    IFS= read -r answer <"$TTY" || answer=""
  fi
  answer="${answer:-$default}"
  printf -v "$var" '%s' "$answer"
}

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

# Reads KEY from an env file without executing it. Strips one pair of
# surrounding single or double quotes.
env_get() {
  local key="$1" file="$2" line value
  [ -f "$file" ] || return 0
  line="$(grep -E "^${key}=" "$file" | tail -n 1 || true)"
  value="${line#*=}"
  case "$value" in
    \'*\') value="${value#\'}"; value="${value%\'}" ;;
    \"*\") value="${value#\"}"; value="${value%\"}" ;;
  esac
  printf '%s' "$value"
}

# has_updater_profile FILE: COMPOSE_PROFILES in FILE includes "updater".
has_updater_profile() {
  case ",$(env_get COMPOSE_PROFILES "$1")," in *,updater,*) return 0 ;; esac
  return 1
}

# has_player_profile FILE: COMPOSE_PROFILES in FILE includes "player".
has_player_profile() {
  case ",$(env_get COMPOSE_PROFILES "$1")," in *,player,*) return 0 ;; esac
  return 1
}

# Why the bundled player needs a single-computer install, for the refusals.
PLAYER_SPLIT_REASON="the bundled player has to run next to both your music and the app, so for now it works only when everything runs on one computer (--role all). On a split install, run your own Navidrome on the music computer and point Settings > Playback in tagave at it (server address, user and password)."

# 32 random bytes as base64 (44 characters): the app secret.
generate_secret() {
  local secret
  secret="$(openssl rand -base64 32 | tr -d '\n')"
  [ -n "$secret" ] || die "could not generate a secret with openssl"
  printf '%s' "$secret"
}

# 32 random bytes as hex (64 characters): the database password. It sits
# inside a postgres:// URL, where base64's + / = would need escaping.
generate_password() {
  local secret
  secret="$(openssl rand -hex 32 | tr -d '\n')"
  [ -n "$secret" ] || die "could not generate a password with openssl"
  printf '%s' "$secret"
}

# A value we are about to write into .env: one line, no single quote.
check_value() {
  local name="$1" value="$2"
  case "$value" in
    *"'"*) die "$name cannot contain a single quote: $value" ;;
  esac
  case "$value" in
    *$'\n'*) die "$name cannot span several lines" ;;
  esac
}

# Versions: "v0.5.0" and "0.5.0" are the same release; images are tagged
# without the v.
normalize_version() {
  case "$1" in
    v[0-9]*) printf '%s' "${1#v}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# A tag goes into .env and into a sed expression: letters, digits, . _ - only.
check_tag() {
  case "$1" in
    *[!A-Za-z0-9._-]*) die "'$1' is not a valid version (expected something like 0.5.0)" ;;
  esac
}

is_release() { printf '%s' "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; }

# version_lt A B: true when release A is older than release B.
version_lt() {
  local IFS=. i
  local -a a b
  read -r -a a <<<"$1"
  read -r -a b <<<"$2"
  for i in 0 1 2; do
    if [ "${a[i]}" -lt "${b[i]}" ]; then return 0; fi
    if [ "${a[i]}" -gt "${b[i]}" ]; then return 1; fi
  done
  return 1
}

# fetch_text URL: prints the body, or nothing when it cannot be fetched.
fetch_text() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --max-time 15 "$1" 2>/dev/null || true
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- --timeout=15 "$1" 2>/dev/null || true
  fi
}

# The newest stable release as a number (0.5.0), or nothing when GitHub
# cannot be reached or nothing is released yet.
latest_release() {
  local tag
  tag="$(fetch_text "$TAGAVE_RELEASES_API/latest" \
    | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -n 1)"
  tag="$(normalize_version "$tag")"
  if is_release "$tag"; then printf '%s' "$tag"; fi
}

release_notes_url() { printf 'https://github.com/%s/releases/tag/v%s' "$TAGAVE_REPO" "$1"; }

# ---------------------------------------------------------------------------
# Signed releases
#
# Every release publishes release-manifest.json (every image by digest per
# platform, the module catalogue, the installer's sha256) and its Ed25519
# signature. When this installer can check that signature (it carries the
# project's public key and openssl 3 can verify Ed25519), it pins every image
# in .env by digest (TAGAVE_DIGEST_*, read by compose.yml) and keeps the
# manifest next to the install for the in-app updater. When it cannot (no
# key yet, an older openssl, a version without a manifest such as edge), it
# says so and the images are pulled by tag, as before; TAGAVE_REQUIRE_SIGNATURE=1
# makes that an error. A manifest that does not match its signature, or that
# names another version, is always an error.
# ---------------------------------------------------------------------------

RELEASE_ASSETS_URL="${TAGAVE_RELEASE_ASSETS_URL:-https://github.com/$TAGAVE_REPO/releases/download}"
REQUIRE_SIGNATURE="${TAGAVE_REQUIRE_SIGNATURE:-0}"
# The project's public release key (deploy/release-keys/*.pem); empty until
# the project has one. A checkout's deploy/release-keys wins over it.
RELEASE_PUBLIC_KEY='-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEANb8LY6SWAf5kUVVnNYNZOU9zAaFEsuUIQJ9w5WtrgHo=
-----END PUBLIC KEY-----'
RELEASE_DIR=""      # temp folder with the checked manifest and signature
RELEASE_VERSION=""  # the version they are for
RELEASE_WHY=""      # why they could not be checked

# The updater's cross-process lock, .updater/repair.lock, held by enable-tunnel
# and disable-tunnel as a tunnel run, and by update: the same body and rules as
# packages/updater/src/repair-lock.ts (written again every 20 s; not written
# for 90 s, or its file not changed for that long when the body cannot be
# read, it was left behind and is taken over).
TUNNEL_LOCK=""        # the lock file while this run holds it
TUNNEL_LOCK_HOLDER=tunnel
TUNNEL_LOCK_TOKEN=""
TUNNEL_LOCK_BEAT=""   # process that writes the time again

# lock_field FILE KEY: KEY in the lock's body, empty when it cannot be read.
lock_field() { sed -n 's/.*"'"$2"'":"\([^"]*\)".*/\1/p' "$1" 2>/dev/null || true; }

# lock_body TOKEN: always the same length for one TOKEN, so it can be written in place.
lock_body() { printf '{"token":"%s","holder":"%s","at":"%s"}' "$1" "$TUNNEL_LOCK_HOLDER" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"; }

# lock_live FILE: somebody holds the lock FILE (BSD date and GNU stat first: each fails cleanly on the other).
lock_live() {
  local at="" seconds=""
  [ -e "$1" ] || return 1
  at="$(lock_field "$1" at)"
  at="${at%%.*}"
  at="${at%Z}"
  # Only a whole time: GNU date reads a bare "Z" as midnight, and a live lock would look stale.
  case "$at" in
    [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9])
      seconds="$(date -u -j -f '%Y-%m-%dT%H:%M:%SZ' "${at}Z" +%s 2>/dev/null || date -u -d "${at}Z" +%s 2>/dev/null || true)" ;;
  esac
  [ -n "$seconds" ] || seconds="$(stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || date +%s)"
  [ $(($(date +%s) - seconds)) -lt 90 ]
}

# lock_id FILE: which file is there, and when it was last written.
lock_id() { stat -c '%i %Y' "$1" 2>/dev/null || stat -f '%i %m' "$1" 2>/dev/null || true; }

# refuse_held_lock: stops when somebody holds the lock, saying who.
refuse_held_lock() {
  local lock="$INSTALL_DIR/.updater/repair.lock" holder
  lock_live "$lock" || return 0
  holder="$(lock_field "$lock" holder)"
  if [ -z "$holder" ] && tunnel_run_saved; then holder=tunnel; fi
  case "$holder" in
    tunnel) holder="The tunnel is being changed" ;;
    module) holder="A module is being turned on or off" ;;
    update) holder="An update is running" ;;
    *) holder="A repair is running" ;;
  esac
  die "$holder on this install. Nothing changed. Wait until it is done, then run this again (Settings > Remote access shows a tunnel run; a turn-off waits up to 10 minutes for a sign-in). One that was cut off lets go after 90 seconds."
}

# refuse_closed_updater: stops when this user cannot write in .updater (the
# updaters 0.7.1 to 0.8.0 made it as root). Not "with sudo": .env would become
# root's, and the owner could no longer read it.
refuse_closed_updater() {
  local dir="$INSTALL_DIR/.updater" owner
  if [ ! -d "$dir" ] || { [ -w "$dir" ] && [ -x "$dir" ]; }; then return 0; fi
  owner="$(file_owner "$INSTALL_DIR")"
  [ "${owner%%:*}" = "$(id -u)" ] || die "you cannot write in $dir. Nothing changed; run this again as the owner of $INSTALL_DIR."
  die "you cannot write in $dir. Nothing changed. Run the command below, then run this again:
  sudo chown -R $owner $(printf '%q' "$dir")"
}

# tunnel_lock: takes the lock until tunnel_unlock, or stops before any change.
tunnel_lock() {
  local dir="$INSTALL_DIR/.updater" lock token seen tries=0
  lock="$dir/repair.lock"
  token="install-$$-$RANDOM$RANDOM"
  refuse_closed_updater
  if [ ! -d "$dir" ]; then
    (umask 077; mkdir "$dir") || die "could not make $dir. Nothing changed; check the disk space, or run this again as the owner of $INSTALL_DIR."
    [ "$(id -u)" != 0 ] || chown "$(file_owner "$INSTALL_DIR")" "$dir" || true
  fi
  # noclobber: the file is created only when there is none.
  until (umask 077; set -C; lock_body "$token" >"$lock") 2>/dev/null; do
    tries=$((tries + 1))
    [ "$tries" -lt 4 ] || die "could not write $lock. Nothing changed; check the disk space, then run this again."
    seen="$(lock_id "$lock")"
    refuse_held_lock
    # Left behind: removed only while it is still the file that looked stale.
    if [ -n "$seen" ] && [ "$seen" = "$(lock_id "$lock")" ]; then rm -f "$lock" || true; fi
  done
  TUNNEL_LOCK="$lock"
  TUNNEL_LOCK_TOKEN="$token"
  # Ends with this run ($$ is the installer here too), or once the lock is no longer ours; not at a write that fails.
  (
    trap - EXIT
    while sleep 20 && kill -0 "$$" && [ "$(lock_field "$lock" token)" = "$token" ]; do lock_body "$token" 1<>"$lock" || true; done
  ) </dev/null >/dev/null 2>&1 &
  TUNNEL_LOCK_BEAT=$!
}

# tunnel_unlock: lets go of the lock when this run holds it (on every exit).
tunnel_unlock() {
  [ -n "$TUNNEL_LOCK" ] || return 0
  { kill "$TUNNEL_LOCK_BEAT" && wait "$TUNNEL_LOCK_BEAT"; } 2>/dev/null || true
  [ "$(lock_field "$TUNNEL_LOCK" token)" != "$TUNNEL_LOCK_TOKEN" ] || rm -f "$TUNNEL_LOCK" || true
  TUNNEL_LOCK=""
}

# tunnel_run_saved: .updater/tunnel.json says a tunnel run is running.
tunnel_run_saved() { grep -q '^  "status": "running"' "$INSTALL_DIR/.updater/tunnel.json" 2>/dev/null; }

# refuse_cut_off_tunnel: the updater died in a tunnel run and puts the whole
# old .env back from its snapshot when it starts, over anything written now.
refuse_cut_off_tunnel() {
  if tunnel_run_saved && [ -e "$INSTALL_DIR/.updater/tunnel-snapshot.json" ]; then
    die "A tunnel change was cut off and is not put back yet. Nothing changed. Start the updater (cd $INSTALL_DIR && docker compose up -d updater) and wait a few minutes, or turn the tunnel off: ./install-tagave.sh disable-tunnel. Then run this again."
  fi
}

# lock_update: update's hold, from before its backup through its last write to
# .env: a tunnel run in between would save the old .env and could put it back.
# Not on the music computer: no tunnel or module run writes .env there.
lock_update() {
  [ "$ROLE" != "files" ] || return 0
  TUNNEL_LOCK_HOLDER=update
  tunnel_lock
  refuse_cut_off_tunnel
}

cleanup_temps() {
  [ -z "${MANIFEST_ERR_FILE:-}" ] || rm -f "$MANIFEST_ERR_FILE"
  [ -z "${RELEASE_DIR:-}" ] || rm -rf "$RELEASE_DIR"
  tunnel_unlock
}
trap cleanup_temps EXIT

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# release_key_file DIR: writes the public key to DIR/key.pem; fails when there is none.
release_key_file() {
  local src="" pem
  if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
    for pem in "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"/deploy/release-keys/*.pem; do
      [ -f "$pem" ] && { src="$pem"; break; }
    done
  fi
  if [ -n "$src" ]; then cp "$src" "$1/key.pem"
  elif [ -n "$RELEASE_PUBLIC_KEY" ]; then printf '%s\n' "$RELEASE_PUBLIC_KEY" >"$1/key.pem"
  else return 1
  fi
}

# check_release VERSION: downloads and checks the signed manifest of VERSION.
# Returns 1 (RELEASE_WHY says why) when it cannot be checked; dies when it
# does not check out.
check_release() {
  local version="$1" dir key_id signed_by
  [ "$RELEASE_VERSION" != "$version" ] || [ -z "$RELEASE_DIR" ] || return 0
  RELEASE_WHY=""
  if ! is_release "$version"; then RELEASE_WHY="$version is not a release"; return 1; fi
  command -v openssl >/dev/null 2>&1 || { RELEASE_WHY="openssl is not installed"; return 1; }
  openssl pkeyutl -help 2>&1 | grep -q -- '-rawin' || { RELEASE_WHY="this openssl cannot check Ed25519 signatures (openssl 3 can)"; return 1; }
  dir="$(mktemp -d "${TMPDIR:-/tmp}/tagave-release.XXXXXX")"
  if ! release_key_file "$dir"; then rm -rf "$dir"; RELEASE_WHY="this installer carries no release key yet"; return 1; fi
  if ! download "$RELEASE_ASSETS_URL/v$version/release-manifest.json" "$dir/manifest" 2>/dev/null \
     || ! download "$RELEASE_ASSETS_URL/v$version/release-manifest.json.sig" "$dir/sig" 2>/dev/null; then
    rm -rf "$dir"; RELEASE_WHY="release $version publishes no signed manifest"; return 1
  fi
  key_id="$(openssl pkey -pubin -in "$dir/key.pem" -outform DER 2>/dev/null >"$dir/key.der" && sha256_of "$dir/key.der" | cut -c1-16)"
  signed_by="$(sed -n 's/^key //p' "$dir/sig" | head -n 1)"
  [ "$(head -n 1 "$dir/sig")" = "tagave-release-signature v1" ] \
    || { rm -rf "$dir"; die "the signature file of release $version is not one tagave writes; nothing was changed."; }
  [ "$signed_by" = "$key_id" ] \
    || { rm -rf "$dir"; die "the manifest of release $version is signed by key $signed_by, which is not the tagave release key ($key_id); nothing was changed."; }
  sed -n 's/^sig //p' "$dir/sig" | { base64 -d 2>/dev/null || base64 -D; } >"$dir/sig.bin"
  openssl pkeyutl -verify -pubin -inkey "$dir/key.pem" -rawin -in "$dir/manifest" -sigfile "$dir/sig.bin" >/dev/null 2>&1 \
    || { rm -rf "$dir"; die "the manifest of release $version does not match its signature: it was changed after tagave signed it. Nothing was changed."; }
  grep -qx "  \"version\": \"$version\"," "$dir/manifest" \
    || { rm -rf "$dir"; die "the signed manifest downloaded for $version describes another release; nothing was changed."; }
  [ -z "$RELEASE_DIR" ] || rm -rf "$RELEASE_DIR"
  RELEASE_DIR="$dir"
  RELEASE_VERSION="$version"
}

# The platform whose digests this computer pulls: DOCKER_DEFAULT_PLATFORM, else Docker's.
release_platform() {
  local p arch
  p="$(env_get DOCKER_DEFAULT_PLATFORM "$INSTALL_DIR/.env")"
  [ -z "$PLATFORM" ] || p="$PLATFORM"
  if [ -n "$p" ]; then printf '%s' "$p"; return 0; fi
  arch="$(docker info --format '{{.Architecture}}' 2>/dev/null || true)"
  [ -n "$arch" ] || arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) printf 'linux/amd64' ;;
    aarch64|arm64) printf 'linux/arm64' ;;
    *) printf 'linux/%s' "$arch" ;;
  esac
}

# release_pins FILE PLATFORM: KEY=sha256:… for each image compose.yml pins.
# The manifest is written two-space indented, one value per line, "env"
# before "platforms" (scripts/release-manifest.mjs).
release_pins() {
  awk -v plat="\"$2\":" '
    /^  "modules":/ { exit }
    /^      "env": / { cur = $2; gsub(/[",]/, "", cur); if (cur == "null") cur = "" }
    $1 == plat && cur != "" { d = $2; gsub(/[",]/, "", d); print cur "=" d }
  ' "$1"
}

# apply_release_pins VERSION: TAGAVE_DIGEST_* in .env from the checked
# manifest (or none, with a warning, when it cannot be checked), and the
# manifest kept next to the install.
apply_release_pins() {
  local version="$1" env_file="$INSTALL_DIR/.env" platform pins=""
  [ -f "$env_file" ] || return 0
  rm -f "$INSTALL_DIR/release-manifest.json" "$INSTALL_DIR/release-manifest.json.sig"
  if check_release "$version"; then
    platform="$(release_platform)"
    pins="$(release_pins "$RELEASE_DIR/manifest" "$platform")"
    [ -n "$pins" ] || die "release $version has no images for this computer ($platform)."
  else
    [ "$REQUIRE_SIGNATURE" != "1" ] || die "cannot check the signature of release $version: $RELEASE_WHY (TAGAVE_REQUIRE_SIGNATURE=1)."
    warn "Release $version is not checked against its signature ($RELEASE_WHY); its images are pulled by tag."
  fi
  # One write: the old pins out, the new ones (if any) in.
  if [ -n "$pins" ] || grep -q '^TAGAVE_DIGEST_' "$env_file"; then
    { grep -v -e '^TAGAVE_DIGEST_' -e '^# images by digest, from the signed manifest' "$env_file" || true
      if [ -n "$pins" ]; then printf '# images by digest, from the signed manifest of %s (install-tagave.sh)\n%s\n' "$version" "$pins"; fi
    } | write_private "$env_file" >/dev/null
  fi
  [ -n "$pins" ] || return 0
  cp "$RELEASE_DIR/manifest" "$INSTALL_DIR/release-manifest.json"
  cp "$RELEASE_DIR/sig" "$INSTALL_DIR/release-manifest.json.sig"
  ok "Release $version: signature checks out; $(printf '%s\n' "$pins" | wc -l | tr -d ' ') images pinned by digest for $platform"
  rm -rf "$RELEASE_DIR"
  RELEASE_DIR=""
  RELEASE_VERSION=""
}

is_port() { case "$1" in ''|*[!0-9]*) return 1 ;; esac; [ "$1" -ge 1 ] && [ "$1" -le 65535 ]; }

detect_address() {
  local addr=""
  if command -v hostname >/dev/null 2>&1 && hostname -I >/dev/null 2>&1; then
    addr="$(hostname -I 2>/dev/null | awk '{print $1}')"
  fi
  if [ -z "$addr" ] && command -v ipconfig >/dev/null 2>&1; then
    addr="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)"
  fi
  if [ -z "$addr" ]; then
    addr="$(hostname 2>/dev/null || echo localhost)"
  fi
  printf '%s' "$addr"
}

is_ipv4() {
  printf '%s' "$1" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$'
}

# This computer's IPv4 addresses, one per line (none when it cannot tell).
local_addresses() {
  {
    if command -v ip >/dev/null 2>&1; then
      ip -o -4 addr show 2>/dev/null | awk '{print $4}' | cut -d/ -f1
    elif command -v ifconfig >/dev/null 2>&1; then
      ifconfig 2>/dev/null | awk '$1 == "inet" {sub("addr:", "", $2); print $2}'
    fi
  } | grep -v '^127\.' | sort -u || true
}

is_local_address() { local_addresses | grep -qxF "$1"; }

detect_timezone() {
  local tz=""
  if [ -n "${TZ:-}" ]; then
    tz="$TZ"
  elif [ -r /etc/timezone ]; then
    tz="$(head -n 1 /etc/timezone)"
  elif [ -L /etc/localtime ]; then
    tz="$(readlink /etc/localtime | sed -n 's#.*/zoneinfo/##p')"
  fi
  printf '%s' "${tz:-UTC}"
}

# </dev/null: when the script arrives on stdin, stdin is the rest of it.
compose() { (cd "$INSTALL_DIR" && docker compose "$@" </dev/null); }

# descendants PID: the children of PID, their children and so on, one per line.
descendants() {
  { ps -A -o pid= -o ppid= 2>/dev/null || ps -o pid= -o ppid= 2>/dev/null || true; } | awk -v root="$1" '
    { kids[$2] = kids[$2] " " $1 }
    END {
      n = split(kids[root], queue, " ")
      for (i = 1; i <= n; i++) {
        print queue[i]
        m = split(kids[queue[i]], more, " ")
        for (j = 1; j <= m; j++) queue[++n] = more[j]
      }
    }'
}

# run_limited SECONDS CMD...: runs CMD, a program or a shell function, for at
# most SECONDS. CMD's output goes to temp files, not through the caller's
# pipe, so a stuck CMD cannot hold a $(...) open; once CMD ends it is printed
# (stdout to stdout, stderr to stderr) and CMD's status returned. At the limit
# CMD and everything it started get TERM, then KILL, nothing is printed and
# the status is 124. It never waits for a killed CMD: a process stuck in the
# kernel on a dead NFS mount (D state) cannot die, and waiting would hang
# here too. That is also why timeout(1) is not used even where it exists:
# GNU timeout waits for its child after the KILL. (macOS has no timeout.)
run_limited() {
  local limit="$1" dir out err pid pids waited=0 status=0
  shift
  # One private folder for both files: one mktemp, one rm.
  dir="$(mktemp -d "${TMPDIR:-/tmp}/tagave-run.XXXXXX")" || return 1
  out="$dir/out"
  err="$dir/err"
  "$@" >"$out" 2>"$err" </dev/null &
  pid=$!
  # waited is in hundredths of a second. Checks often at first, so a quick
  # CMD costs next to nothing, then every 0.1 s.
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$waited" -ge $((limit * 100)) ]; then
      pids="$(descendants "$pid" | tr '\n' ' ')"
      # Out of the job table: no "Terminated" line, and nothing to wait for.
      disown "$pid" 2>/dev/null || true
      # shellcheck disable=SC2086 # one word per pid
      kill -TERM "$pid" $pids 2>/dev/null || true
      # Up to 1 s for TERM to end it (most CMDs go at once), then KILL what is left.
      waited=0
      while [ "$waited" -lt 10 ] && kill -0 "$pid" 2>/dev/null; do sleep 0.1; waited=$((waited + 1)); done
      # shellcheck disable=SC2086
      kill -KILL "$pid" $pids 2>/dev/null || true
      rm -rf "$dir"
      return 124
    fi
    if [ "$waited" -lt 50 ]; then
      sleep 0.02; waited=$((waited + 2))
    else
      sleep 0.1; waited=$((waited + 10))
    fi
  done
  wait "$pid" || status=$?
  # An empty file is not printed: no cat for it.
  [ ! -s "$out" ] || cat "$out"
  [ ! -s "$err" ] || cat "$err" >&2
  rm -rf "$dir"
  return "$status"
}

# How long tagave waits for Docker, and for a music share's server, before it
# says they don't answer. TAGAVE_TEST_DOCKER_WAIT and TAGAVE_TEST_SHARE_WAIT
# (test only, whole seconds) set them, so the tests of a silent Docker or
# share need not wait the full time.
DOCKER_WAIT=10
SHARE_WAIT=5
case "${TAGAVE_TEST_DOCKER_WAIT:-}" in ''|*[!0-9]*|0*) ;; *) DOCKER_WAIT="$TAGAVE_TEST_DOCKER_WAIT" ;; esac
case "${TAGAVE_TEST_SHARE_WAIT:-}" in ''|*[!0-9]*|0*) ;; *) SHARE_WAIT="$TAGAVE_TEST_SHARE_WAIT" ;; esac
# How long enable-tunnel waits for cloudflared to connect to Cloudflare
# (TAGAVE_TEST_TUNNEL_WAIT, test only, whole seconds).
TUNNEL_WAIT=60
case "${TAGAVE_TEST_TUNNEL_WAIT:-}" in ''|*[!0-9]*|0*) ;; *) TUNNEL_WAIT="$TAGAVE_TEST_TUNNEL_WAIT" ;; esac

docker_silent() {
  printf '%serror:%s %s\n' "$C_RED" "$C_OFF" "Docker isn't answering. Restart Docker or the computer, then run the installer again." >&2
  exit 6
}

# manifest IMAGE: prints the image manifest. On failure it prints nothing,
# returns 1 and leaves docker's error in $MANIFEST_ERR_FILE for
# explain_missing_image.
MANIFEST_ERR_FILE=""
manifest() { docker manifest inspect "$1" 2>"${MANIFEST_ERR_FILE:-/dev/null}"; }

image_exists() { manifest "$1" >/dev/null; }

# Stops with the reason the last manifest lookup failed. A registry answers a
# private image and a missing one alike ("unauthorized", "denied" or
# "manifest unknown"), so only a network failure is told apart.
explain_missing_image() {
  local image="$1" err=""
  [ -z "$MANIFEST_ERR_FILE" ] || err="$(cat "$MANIFEST_ERR_FILE" 2>/dev/null || true)"
  case "$err" in
    *'no such host'*|*'dial tcp'*|*'i/o timeout'*|*'network is unreachable'*|*'connection refused'*|*'TLS handshake timeout'*)
      die "could not reach ${image%%/*}. Check this computer's internet connection (docker said: $err)" ;;
  esac
  die "the tagave image $image is not public or not published. This is not a problem with your computer: see https://github.com/$TAGAVE_REPO/blob/main/docs/install.md for other ways to install. If you were given access to the images, run 'docker login ${image%%/*}' and try again."
}

# ---------------------------------------------------------------------------
# Steps
# ---------------------------------------------------------------------------

check_prerequisites() {
  step "Checking this computer"

  command -v docker >/dev/null 2>&1 \
    || die "Docker is not installed. Install it from https://docs.docker.com/get-docker/ and run this again."
  # Each Docker call is bounded: a Docker that does not answer exits 6.
  local rc=0 server_version=""
  run_limited "$DOCKER_WAIT" docker info >/dev/null 2>&1 || rc=$?
  [ "$rc" != 124 ] || docker_silent
  [ "$rc" = 0 ] \
    || die "Docker is installed but not reachable. Start Docker, or add your user to the docker group, then run this again."
  rc=0
  server_version="$(run_limited "$DOCKER_WAIT" docker version --format '{{.Server.Version}}' 2>/dev/null)" || rc=$?
  [ "$rc" != 124 ] || docker_silent
  ok "Docker $server_version"

  local compose_version="" major minor
  rc=0
  compose_version="$(run_limited "$DOCKER_WAIT" docker compose version --short 2>/dev/null)" || rc=$?
  [ "$rc" != 124 ] || docker_silent
  [ -n "$compose_version" ] \
    || die "Docker Compose v2 is missing. Install the docker-compose-plugin package (or Docker Desktop)."
  compose_version="${compose_version#v}"
  major="${compose_version%%.*}"
  minor="${compose_version#*.}"; minor="${minor%%.*}"
  case "$major$minor" in *[!0-9]*|'') major=0; minor=0 ;; esac
  if [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -lt 20 ]; }; then
    die "Docker Compose $compose_version is too old; tagave needs 2.20 or newer."
  fi
  ok "Docker Compose $compose_version"

  command -v openssl >/dev/null 2>&1 || die "openssl is needed to generate secrets. Install it and run this again."

  local parent free_kb
  parent="$INSTALL_DIR"
  while [ ! -d "$parent" ]; do parent="$(dirname "$parent")"; done
  free_kb="$(df -Pk "$parent" | awk 'NR==2 {print $4}')"
  if [ -n "$free_kb" ] && [ "$free_kb" -lt 5242880 ]; then
    warn "Less than 5 GB free at $parent. Images, database and cover art need room to grow."
  fi
}

collect_answers() {
  local existing="$INSTALL_DIR/.env"
  local arg_db_host="$DB_HOST" arg_db_port="$DB_PORT" arg_version="$VERSION" arg_app_url="$APP_URL"

  # A previous install supplies the defaults for everything it recorded.
  if [ -f "$existing" ]; then
    [ -n "$ROLE" ]      || ROLE="$(env_get TAGAVE_ROLE "$existing")"
    [ -n "$MUSIC_DIR" ] || MUSIC_DIR="$(env_get MUSIC_DIR "$existing")"
    if [ -z "$MUSIC_WRITABLE" ] && [ "$(env_get TAGAVE_MUSIC_MODE "$existing")" = "rw" ]; then MUSIC_WRITABLE=1; fi
    [ -n "$PORT" ]      || PORT="$(env_get TAGAVE_PORT "$existing")"
    if [ -z "$VERSION" ]; then
      VERSION="$(env_get TAGAVE_VERSION "$existing")"
      [ -z "$VERSION" ] || VERSION_FROM_ENV_FILE=1
    fi
    [ -n "$TIMEZONE" ]  || TIMEZONE="$(env_get TZ "$existing")"
    [ -n "$DB_HOST" ]   || DB_HOST="$(env_get DB_HOST "$existing")"
    [ -n "$DB_PORT" ]   || DB_PORT="$(env_get DB_PORT "$existing")"
    [ -n "$DB_BIND" ]   || DB_BIND="$(env_get DB_BIND "$existing")"
    [ -n "$BACKUP_DIR" ] || BACKUP_DIR="$(env_get TAGAVE_BACKUP_DIR "$existing")"
    [ -n "$BACKUP_DIR" ] || BACKUP_DIR="$(env_get BACKUP_DIR "$existing")"
    [ -n "$ADVERTISE_ADDRESS" ] || ADVERTISE_ADDRESS="$(env_get TAGAVE_ADVERTISE_ADDRESS "$existing")"
    [ -n "$APP_URL" ]   || APP_URL="$(env_get TAGAVE_APP_URL "$existing")"
    [ -n "$PUBLIC_URL" ] || PUBLIC_URL="$(env_get PUBLIC_URL "$existing")"
    if [ -z "$BEHIND_HTTPS" ] && [ "$(env_get ALLOW_INSECURE_HTTP "$existing")" = "false" ]; then
      BEHIND_HTTPS=1
    fi
    if [ -z "$WITH_UPDATER" ] && has_updater_profile "$existing"; then WITH_UPDATER=1; fi
    if [ -z "$WITH_PLAYER" ] && has_player_profile "$existing"; then WITH_PLAYER=1; fi
    [ -n "$PLAYER_PORT" ] || PLAYER_PORT="$(env_get TAGAVE_PLAYER_PORT "$existing")"
  fi

  step "Setup"
  if [ -z "$ROLE" ] && [ -n "$TTY" ]; then
    say "  What should run on this computer?"
    say "    all    everything (most people want this)"
    say "    app    database and web app; the file worker runs on the computer with your music"
    say "    files  only the file worker, connecting to an app computer set up earlier"
  fi
  ask ROLE "Role (all, app or files)" "all"
  case "$ROLE" in all|app|files) ;; *) die "role must be all, app or files, not '$ROLE'" ;; esac

  if [ "$ROLE" = "files" ]; then
    if [ -z "$FROM_FILE" ] && [ -z "$DB_HOST" ] && [ -n "$TTY" ]; then
      say "  The app computer wrote $WORKER_ENV_NAME into its install folder. Copy it here"
      say "  and give its path, or leave empty to enter the app computer's address yourself."
      ask FROM_FILE "Path to $WORKER_ENV_NAME" ""
    fi
    if [ -n "$FROM_FILE" ]; then
      [ -f "$FROM_FILE" ] || die "$FROM_FILE does not exist"
      # The file from the app computer beats what an earlier install
      # recorded here; an explicit flag beats both.
      local from_value
      from_value="$(env_get DB_HOST "$FROM_FILE")"
      DB_HOST="${arg_db_host:-${from_value:-$DB_HOST}}"
      from_value="$(env_get DB_PORT "$FROM_FILE")"
      DB_PORT="${arg_db_port:-${from_value:-$DB_PORT}}"
      from_value="$(env_get TAGAVE_VERSION "$FROM_FILE")"
      VERSION="${arg_version:-${from_value:-$VERSION}}"
      from_value="$(env_get TAGAVE_APP_URL "$FROM_FILE")"
      APP_URL="${arg_app_url:-${from_value:-$APP_URL}}"
      # The file worker runs the app computer's version, edge included.
      VERSION_FROM_ENV_FILE=0
    fi
    ask DB_HOST "Address of the app computer" ""
    [ -n "$DB_HOST" ] || die "a file worker needs the app computer's address: pass --from $WORKER_ENV_NAME or --db-host"
    ask DB_PORT "Database port on the app computer" "5432"
    is_port "$DB_PORT" || die "database port must be a number from 1 to 65535, not '$DB_PORT'"
  fi

  if [ "$ROLE" = "app" ]; then
    ask ADVERTISE_ADDRESS "Address the music computer uses to reach this one" "$(detect_address)"
    ask DB_PORT "Port to publish the database on" "5432"
    is_port "$DB_PORT" || die "database port must be a number from 1 to 65535, not '$DB_PORT'"
    settle_db_bind
  fi

  if [ "$ROLE" != "files" ]; then
    ask PORT "Web app port" "3100"
    is_port "$PORT" || die "port must be a number from 1 to 65535, not '$PORT'"
  fi

  if [ "$ROLE" != "app" ]; then
    local default_music=""
    # /mnt/music is often the share's mount point itself: look at it only
    # when its mount is local or its server answers.
    if [ -z "$MUSIC_DIR" ]; then
      music_share /mnt/music
      case "$SHARE_KIND" in
        local|answers) if [ -d /mnt/music ]; then default_music="/mnt/music"; fi ;;
        unknown) if run_limited 10 test -d /mnt/music; then default_music="/mnt/music"; fi ;;
        # With nobody to ask, the share stays the music folder: check_music_dir
        # says it doesn't answer, and nothing starts until it does.
        silent) [ -n "$TTY" ] || default_music="/mnt/music" ;;
      esac
    fi
    if [ -n "$TTY" ] && [ -z "$MUSIC_DIR" ]; then
      say "  Your music folder on this computer. A network share (NFS, SMB) has to be"
      say "  mounted on this computer first; give the folder it is mounted on."
    fi
    ask MUSIC_DIR "Music folder" "$default_music"
    if [ -z "$MUSIC_DIR" ]; then
      MUSIC_DIR="$INSTALL_DIR/music"
      warn "No music folder given. Using the empty folder $MUSIC_DIR; point MUSIC_DIR in .env at your library later."
    fi
    # By the text alone: a cd into the folder could hang on a dead share.
    case "$MUSIC_DIR" in /*) ;; *) MUSIC_DIR="$PWD/${MUSIC_DIR#./}" ;; esac
  fi

  ask TIMEZONE "Timezone" "$(detect_timezone)"

  if [ "$ROLE" = "files" ] && [ "$WITH_UPDATER" = "1" ]; then
    die "the in-app updater runs next to the app; add it on the app computer (--with-updater there), not with --role files"
  fi
  if [ "$ROLE" != "files" ] && [ -z "$WITH_UPDATER" ] && [ -n "$TTY" ]; then
    say "  Optional: the in-app updater lets Settings > Updates install a new release"
    say "  (backup, restart, health check, roll back on failure). It holds the Docker"
    say "  socket, which is root on this computer; docs/security.md has the details."
    local add_updater=""
    ask add_updater "Add the in-app updater? (y/N)" "n"
    case "$add_updater" in y|Y|yes|Yes|YES) WITH_UPDATER=1 ;; *) WITH_UPDATER=0 ;; esac
  fi

  if [ "$ROLE" != "all" ] && [ "$WITH_PLAYER" = "1" ]; then
    die "$PLAYER_SPLIT_REASON"
  fi
  if [ "$ROLE" = "all" ] && [ -z "$WITH_PLAYER" ] && [ -n "$TTY" ]; then
    say "  Optional: the player, a bundled Navidrome. It plays your albums inside tagave"
    say "  and lets phone apps (Symfonium, Amperfy, play:Sub...) stream your library. It"
    say "  reads your music read-only and publishes a port on this computer's network."
    local add_player=""
    ask add_player "Add the player (plays your albums in tagave through a bundled Navidrome)? (y/N)" "n"
    case "$add_player" in y|Y|yes|Yes|YES) WITH_PLAYER=1 ;; *) WITH_PLAYER=0 ;; esac
  fi
  if [ "$WITH_PLAYER" = "1" ]; then
    ask PLAYER_PORT "Player port for phone apps" "4533"
  fi
  PLAYER_PORT="${PLAYER_PORT:-4533}"
  is_port "$PLAYER_PORT" || die "player port must be a number from 1 to 65535, not '$PLAYER_PORT'"
  if [ "$WITH_PLAYER" = "1" ] && [ "$PLAYER_PORT" = "$PORT" ]; then
    die "the player and the web app cannot share port $PORT; pick another with --player-port"
  fi

  check_value "install directory" "$INSTALL_DIR"
  check_value "music folder" "$MUSIC_DIR"
  check_value "timezone" "$TIMEZONE"
  check_value "address" "$ADVERTISE_ADDRESS$DB_HOST$DB_BIND"
  check_value "app address" "$APP_URL"
}

# Where the published Postgres listens. Docker publishes ports past ufw and
# firewalld on Linux, so "allow only the music computer in the firewall" does
# not work; listening on one address is what limits who can connect.
settle_db_bind() {
  local default_bind=""
  if [ -z "$DB_BIND" ]; then
    if is_ipv4 "$ADVERTISE_ADDRESS" && is_local_address "$ADVERTISE_ADDRESS"; then
      default_bind="$ADVERTISE_ADDRESS"
    fi
    if [ -n "$TTY" ]; then
      say "  The database listens on one address of this computer, so only networks"
      say "  that address is on can reach it. Pick your home network or VPN address"
      say "  (0.0.0.0 means every network this computer is on)."
    fi
    ask DB_BIND "Address the database listens on" "$default_bind"
  fi
  [ -n "$DB_BIND" ] \
    || die "pick the address the database listens on with --db-bind (an address of this computer that the music computer can reach, such as its home network or Tailscale address)."
  if [ "$DB_BIND" = "0.0.0.0" ]; then
    warn "The database will listen on every network this computer is on. On Linux, Docker opens published ports past ufw and firewalld, so a firewall rule will not keep others out; see docs/install.md."
  elif ! is_ipv4 "$DB_BIND"; then
    die "--db-bind needs an IPv4 address of this computer, not '$DB_BIND'"
  elif local_addresses | grep -q . && ! is_local_address "$DB_BIND"; then
    die "$DB_BIND is not an address of this computer, so Docker cannot listen on it. Addresses here: $(local_addresses | tr '\n' ' ')"
  fi
}

# valid_server TEXT: prints TEXT when it is an IPv4 address, a hostname, or a
# bracketed IPv6 address (printed bare), and returns 1 otherwise. The same
# rule as validServer in packages/updater/src/music-probe.ts.
valid_server() {
  local text="$1" octet='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
  local ipv4="^($octet\\.){3}$octet\$" ipv6='^\[([0-9A-Fa-f:.]+)\]$'
  local host='^[A-Za-z0-9][A-Za-z0-9-]{0,62}(\.[A-Za-z0-9-]{1,63})*$'
  if [[ $text =~ $ipv4 ]]; then printf '%s' "$text"; return 0; fi
  if [[ $text =~ $ipv6 ]]; then
    case "${BASH_REMATCH[1]}" in *:*) printf '%s' "${BASH_REMATCH[1]}"; return 0 ;; esac
    return 1
  fi
  if [ "${#text}" -le 253 ] && [[ $text =~ $host ]]; then printf '%s' "$text"; return 0; fi
  return 1
}

# An awk function: mountinfo and fstab write space, tab, newline and backslash
# in paths as \ooo, and decode(s) turns them back.
# shellcheck disable=SC2016 # awk code, not shell
MOUNT_DECODE_AWK='
    function decode(s,   out, i, c) {
      out = ""
      while ((i = index(s, "\\")) > 0) {
        c = substr(s, i + 1, 3)
        if (c ~ /^[0-7][0-7][0-7]$/) {
          out = out substr(s, 1, i - 1) sprintf("%c", substr(c, 1, 1) * 64 + substr(c, 2, 1) * 8 + substr(c, 3, 1))
          s = substr(s, i + 4)
        } else {
          out = out substr(s, 1, i)
          s = substr(s, i + 1)
        }
      }
      return out s
    }'

# music_mount DIR: prints "fstype server" for the mount that holds DIR (the
# longest mount point over it, on a / boundary), from the mount table. The
# server is empty for a local mount, or when it is not a valid name. Without
# a mount table (macOS) it prints nothing. Only fstype and server leave here:
# the mount's options can hold a user name.
# TAGAVE_TEST_MOUNTINFO (test only): a file read in place of /proc/self/mountinfo.
music_mount() {
  local file="${TAGAVE_TEST_MOUNTINFO:-/proc/self/mountinfo}" dir="$1" line fstype source re host=""
  [ -r "$file" ] || return 0
  while [ "${#dir}" -gt 1 ] && [ "${dir%/}" != "$dir" ]; do dir="${dir%/}"; done
  # ENVIRON, not -v: awk -v would read backslashes in the path as escapes.
  line="$(MOUNT_DIR="$dir" awk "$MOUNT_DECODE_AWK"'
    BEGIN { dir = ENVIRON["MOUNT_DIR"]; best = -1 }
    {
      sep = 0
      for (i = 7; i <= NF; i++) if ($i == "-") { sep = i; break }
      if (!sep || sep + 2 > NF) next
      mp = decode($5)
      if (mp == "/") { if (substr(dir, 1, 1) != "/") next }
      else if (dir != mp && substr(dir, 1, length(mp) + 1) != mp "/") next
      # >=: a later mount on the same point sits on top of the earlier one.
      if (length(mp) >= best) { best = length(mp); fstype = $(sep + 1); source = $(sep + 2) }
    }
    END { if (best >= 0) print fstype, source }
  ' "$file" 2>/dev/null)" || return 0
  [ -n "$line" ] || return 0
  fstype="${line%% *}"
  source="${line#* }"
  case "$fstype" in
    nfs|nfs4)  re='^(\[[^]]*\]|[^:]+):/' ;;
    cifs|smb3) re='^//(\[[^]]*\]|[^/]+)/' ;;
    *) printf '%s\n' "$fstype"; return 0 ;;
  esac
  if [[ $source =~ $re ]]; then host="$(valid_server "${BASH_REMATCH[1]}" || true)"; fi
  printf '%s %s\n' "$fstype" "$host"
}

MUSIC_SILENT=0  # 1: the music share did not answer, so the folder was not looked at

# music_share DIR: what holds DIR, before anything looks at DIR itself. Sets
# SHARE_KIND to local, answers (a share whose server answers), silent (a
# share whose server does not) or unknown (a share whose server name tagave
# cannot check), and SHARE_SERVER. A folder test on a share whose server is
# gone can hang for good, so the server is asked first. One try is enough:
# this only decides whether to look at the folder now.
SHARE_KIND=local
SHARE_SERVER=""
music_share() {
  local fstype="" server="" port=""
  SHARE_KIND=local; SHARE_SERVER=""
  read -r fstype server <<<"$(music_mount "$1")" || true
  case "$fstype" in
    nfs|nfs4)  port=2049 ;;
    cifs|smb3) port=445 ;;
    *) return 0 ;;
  esac
  SHARE_SERVER="$server"
  if [ -z "$server" ]; then SHARE_KIND=unknown; return 0; fi
  # shellcheck disable=SC2016 # $1 and $2 expand in the inner bash
  if run_limited "$SHARE_WAIT" bash -c 'exec 3<>"/dev/tcp/$1/$2"' _ "$server" "$port" >/dev/null 2>&1; then
    SHARE_KIND=answers
  else
    SHARE_KIND=silent
  fi
}

# mount_points: every mount point in the mount table, one per line. Without
# a mount table (macOS) it prints nothing.
mount_points() {
  local file="${TAGAVE_TEST_MOUNTINFO:-/proc/self/mountinfo}"
  [ -r "$file" ] || return 0
  awk "$MOUNT_DECODE_AWK"'
    { for (i = 7; i <= NF; i++) if ($i == "-") { print decode($5); next } }
  ' "$file" 2>/dev/null || true
}

# fstab_entry DIR: prints "fstype options" of the /etc/fstab line that mounts
# on DIR (the last one, as mount reads it), or nothing. The options stay
# inside the installer: they can hold a user name.
# TAGAVE_TEST_FSTAB (test only): a file read in place of /etc/fstab.
fstab_entry() {
  local file="${TAGAVE_TEST_FSTAB:-/etc/fstab}"
  [ -r "$file" ] || return 0
  MOUNT_DIR="$1" awk "$MOUNT_DECODE_AWK"'
    BEGIN { dir = ENVIRON["MOUNT_DIR"]; found = "" }
    /^[ \t]*#/ || NF < 3 { next }
    {
      mp = decode($2)
      while (length(mp) > 1 && substr(mp, length(mp)) == "/") mp = substr(mp, 1, length(mp) - 1)
      if (mp == dir) found = $3 " " (NF >= 4 ? $4 : "defaults")
    }
    END { if (found != "") print found }
  ' "$file" 2>/dev/null || true
}

# host_fact HOOK SECONDS CMD...: the value of the variable HOOK when a test
# sets it, otherwise what CMD prints, with a limit of SECONDS. Returns 1 when
# CMD fails or runs out of time.
host_fact() {
  local hook="$1" limit="$2"
  shift 2
  if [ -n "${!hook:-}" ]; then printf '%s\n' "${!hook}"; return 0; fi
  run_limited "$limit" "$@" 2>/dev/null
}

# Which folder the file worker and the player mount for the music. direct:
# MUSIC_DIR itself on /mnt/music, as every install before had it. parent:
# LAYOUT_PARENT, the folder that holds the music share, with the share
# LAYOUT_NAME inside it, so a share that is off cannot stop the parts starting.
MUSIC_LAYOUT=direct
LAYOUT_PARENT=""
LAYOUT_NAME=""

# keep_direct REASON: keeps the direct layout and says why, in one line.
keep_direct() {
  MUSIC_LAYOUT=direct; LAYOUT_PARENT=""; LAYOUT_NAME=""
  say "  Music folder mounted directly: $1."
}

# pick_music_layout: picks the parent layout only when every check passes:
# Linux; MUSIC_DIR a mount point, or an fstab or automount target; a writable
# install; a name the worker can link to; a safe parent (the folder right
# above, under /mnt, /media or /srv, or named with --music-parent; never /,
# /home, the home folder, the install folder or one above it, or Docker's
# data); the parent's mount passes new mounts on (shared); Docker not
# rootless, the snap or Docker Desktop. Last, it lists what else the parent holds and asks
# once on a terminal; without one it goes on only when all of it is mount
# points. Anything else keeps the direct layout, with one line why. It reads
# the mount table, fstab and the parent folder, never MUSIC_DIR, which may sit
# on a share that does not answer, and each command it runs has a short
# limit. TAGAVE_TEST_UNAME_S, TAGAVE_TEST_PROPAGATION, TAGAVE_TEST_DOCKER_ROOT,
# TAGAVE_TEST_DOCKER_SECURITY, TAGAVE_TEST_DOCKER_OS, TAGAVE_TEST_DOCKER_PATH
# and TAGAVE_TEST_PARENT_DIR (a folder listed in place of the parent) stand in
# for the host's answers in tests; docker info is skipped only when all three
# TAGAVE_TEST_DOCKER_ROOT, _SECURITY and _OS are set.
#
# --music-direct, or TAGAVE_MUSIC_LAYOUT=direct in the .env an earlier
# --music-direct wrote, keeps the direct layout for good (MUSIC_KEEP_DIRECT,
# and write_env writes the key again). A run with --music-parent undoes it:
# it is a new choice, so the checks run and the key is not written.
MUSIC_KEEP_DIRECT=0
pick_music_layout() {
  MUSIC_LAYOUT=direct; LAYOUT_PARENT=""; LAYOUT_NAME=""; MUSIC_KEEP_DIRECT=0
  [ "$ROLE" != "app" ] || return 0
  local dir="$MUSIC_DIR" parent name named points system propagation info="" root security
  local docker_path resolved="" entries entry others="" plain=0 share_all=""
  local info_root="" info_security="" info_os="" docker_os
  local name_re='^[A-Za-z0-9._ -]+$'
  if [ "$MUSIC_DIRECT" = 1 ]; then
    MUSIC_KEEP_DIRECT=1
    keep_direct "you asked for it with --music-direct"; return 0
  fi
  if [ -z "$MUSIC_PARENT" ] && [ "$(env_get TAGAVE_MUSIC_LAYOUT "$INSTALL_DIR/.env")" = direct ]; then
    MUSIC_KEEP_DIRECT=1
    keep_direct "you asked for it with --music-direct (TAGAVE_MUSIC_LAYOUT=direct in .env)"; return 0
  fi

  system="$(host_fact TAGAVE_TEST_UNAME_S 5 uname -s)" || system=""
  if [ "$system" != Linux ]; then keep_direct "this computer is not Linux"; return 0; fi

  while [ "${#dir}" -gt 1 ] && [ "${dir%/}" != "$dir" ]; do dir="${dir%/}"; done
  points="$(mount_points)"
  if ! grep -qxF -- "$dir" <<<"$points" && [ -z "$(fstab_entry "$dir")" ]; then
    keep_direct "the music folder $dir is not a mount point or an fstab entry"; return 0
  fi
  # A share mounted on the host after the parts started comes into the parent
  # mount writable, even when that mount is read-only. So a read-only install
  # keeps the share itself as its mount, which stays read-only.
  if [ "$MUSIC_WRITABLE" != 1 ]; then
    if [ -n "$MUSIC_PARENT" ]; then
      keep_direct "a read-only music folder stays read-only only when it is mounted directly (--music-parent needs --music-writable)"; return 0
    fi
    keep_direct "a read-only music folder stays read-only only when it is mounted directly"; return 0
  fi

  parent="${dir%/*}"
  [ -n "$parent" ] || parent=/
  name="${dir##*/}"
  # The worker links /mnt/music to /mnt/.host/NAME and takes only such names.
  if ! [[ $name =~ $name_re ]] || [ "$name" = . ] || [ "$name" = .. ]; then
    keep_direct "the music folder's name, $name, has characters tagave can't use there"; return 0
  fi
  if [ -n "$MUSIC_PARENT" ]; then
    named="$MUSIC_PARENT"
    while [ "${#named}" -gt 1 ] && [ "${named%/}" != "$named" ]; do named="${named%/}"; done
    if [ "$named" != "$parent" ]; then
      keep_direct "--music-parent $MUSIC_PARENT is not the folder right above $dir"; return 0
    fi
  fi

  case "$parent" in
    /|/home) keep_direct "the folder above it, $parent, is too wide to share"; return 0 ;;
  esac
  case "$parent/" in
    */./*|*/../*) keep_direct "the folder above it, $parent, is not a plain path"; return 0 ;;
  esac
  if [ -n "${HOME:-}" ] && [ "$parent" = "${HOME%/}" ]; then
    keep_direct "the folder above it, $parent, is your home folder"; return 0
  fi
  case "$INSTALL_DIR/" in
    "$parent"/*) keep_direct "the folder above it, $parent, holds the install folder"; return 0 ;;
  esac
  if [ -z "$MUSIC_PARENT" ]; then
    case "$parent" in
      /mnt|/mnt/*|/media|/media/*|/srv|/srv/*) ;;
      *) keep_direct "the folder above it, $parent, is not under /mnt, /media or /srv (name it with --music-parent)"; return 0 ;;
    esac
  fi

  # A share mounted later must show up inside the parts: the parent's mount
  # has to pass new mounts on.
  propagation="$(host_fact TAGAVE_TEST_PROPAGATION 5 findmnt -no PROPAGATION --target "$parent")" || propagation=""
  propagation="${propagation//[[:space:]]/}"
  case ",$propagation," in
    *,shared,*) ;;
    ,,) keep_direct "tagave can't tell whether mounts under $parent reach the parts (findmnt gave no answer)"; return 0 ;;
    *) keep_direct "mounts under $parent do not reach the parts (its mount is $propagation, not shared)"; return 0 ;;
  esac

  if [ -z "${TAGAVE_TEST_DOCKER_ROOT:-}" ] || [ -z "${TAGAVE_TEST_DOCKER_SECURITY:-}" ] || [ -z "${TAGAVE_TEST_DOCKER_OS:-}" ]; then
    info="$(run_limited "$DOCKER_WAIT" docker info --format '{{.DockerRootDir}}{{"\n"}}{{range .SecurityOptions}}{{.}} {{end}}{{"\n"}}{{.OperatingSystem}}' 2>/dev/null)" || info=""
  fi
  { IFS= read -r info_root; IFS= read -r info_security; IFS= read -r info_os; } <<<"$info" || true
  root="${TAGAVE_TEST_DOCKER_ROOT:-$info_root}"
  security="${TAGAVE_TEST_DOCKER_SECURITY:-$info_security}"
  docker_os="${TAGAVE_TEST_DOCKER_OS:-$info_os}"
  if [ -z "$root" ]; then keep_direct "Docker didn't say where it keeps its data"; return 0; fi
  case "${root%/}/" in
    "$parent"/*) keep_direct "the folder above it, $parent, holds Docker's data"; return 0 ;;
  esac
  case "$parent/" in
    "${root%/}"/*) keep_direct "the folder above it, $parent, is inside Docker's data"; return 0 ;;
  esac
  # Rootless Docker runs in a mount namespace of its own: until a share
  # mounted later is known to reach it, it keeps the direct layout.
  case " $security " in
    *name=rootless*) keep_direct "Docker runs rootless"; return 0 ;;
  esac
  # Docker Desktop runs containers in a virtual machine of its own, which does
  # not get the shares this computer mounts later.
  case "$docker_os" in
    *"Docker Desktop"*) keep_direct "Docker Desktop does not pass later mounts on"; return 0 ;;
  esac
  docker_path="${TAGAVE_TEST_DOCKER_PATH:-}"
  if [ -z "$docker_path" ]; then
    docker_path="$(command -v docker || true)"
    [ -z "$docker_path" ] || resolved="$(run_limited 5 readlink -f "$docker_path" 2>/dev/null)" || resolved=""
  fi
  case "$docker_path" in /snap/*) resolved="$docker_path" ;; esac
  case "$resolved" in
    /snap/*|*/snap) keep_direct "Docker is the snap package, which only sees some folders"; return 0 ;;
  esac

  # Names only: the parent is a local folder, but what it holds may be other
  # shares, and a stat on one whose server is gone could hang.
  # shellcheck disable=SC2016 # $1 expands in the inner bash
  entries="$(run_limited 5 bash -c 'shopt -s nullglob dotglob; for e in "$1"/*; do printf "%s\n" "${e##*/}"; done' \
    _ "${TAGAVE_TEST_PARENT_DIR:-$parent}")" || { keep_direct "tagave can't list the folder above it, $parent"; return 0; }
  while IFS= read -r entry; do
    if [ -z "$entry" ] || [ "$entry" = "$name" ]; then continue; fi
    others="${others:+$others, }$entry"
    grep -qxF -- "$parent/$entry" <<<"$points" || plain=1
  done <<<"$entries"
  if [ -n "$others" ]; then
    say "  The folder above your music, $parent, also holds: $others"
    if [ -n "$TTY" ]; then
      ask share_all "Let tagave see all of $parent? (y/N)" "n"
      case "$share_all" in
        y|Y|yes|Yes|YES) ;;
        *) keep_direct "you chose not to share all of $parent"; return 0 ;;
      esac
    elif [ "$plain" = 1 ]; then
      keep_direct "$parent also holds folders that are not mounts, and there is no terminal to ask"; return 0
    fi
  fi

  MUSIC_LAYOUT=parent; LAYOUT_PARENT="$parent"; LAYOUT_NAME="$name"
  ok "Mounting $parent, the folder above the music folder, so tagave starts while the share is off"
}

# advise_mount_options: when MUSIC_DIR is an fstab entry without nofail (or,
# for an NFS or SMB share, without _netdev), prints the line tagave suggests,
# once. A noauto line is not mounted at boot, so it gets none. The example
# keeps the server 192.0.2.10: nothing of the owner's own line is printed, as
# its options can hold a user name. It never edits fstab.
advise_mount_options() {
  [ "$ROLE" != "app" ] || return 0
  local dir="$MUSIC_DIR" entry fstype options shown
  while [ "${#dir}" -gt 1 ] && [ "${dir%/}" != "$dir" ]; do dir="${dir%/}"; done
  entry="$(fstab_entry "$dir")"
  [ -n "$entry" ] || return 0
  fstype="${entry%% *}"
  options=",${entry#* },"
  case "$options" in *,noauto,*) return 0 ;; esac
  case "$options" in
    *,nofail,*)
      case "$fstype" in nfs|nfs4|cifs|smb3) ;; *) return 0 ;; esac
      case "$options" in *,_netdev,*) return 0 ;; esac
      warn "The line for $dir in /etc/fstab has no _netdev, so the share may be mounted before the network is up." ;;
    *)
      warn "The line for $dir in /etc/fstab has no nofail, so this computer may wait or stop at boot while the NAS is off." ;;
  esac
  # fstab writes a space in a path as \040. sed, not ${dir// /...}: bash 5.2
  # reads & and \ in that replacement (patsub_replacement), and bash 3.2 keeps
  # quotes around one literally.
  shown="$(printf '%s' "$dir" | sed 's/ /\\040/g')"
  say "  tagave suggests a line like this one, with your own server and export (tagave never edits fstab):"
  say "    192.0.2.10:/export/music  $shown  nfs4  hard,_netdev,nofail,x-systemd.automount,x-systemd.mount-timeout=30  0 0"
}

check_music_dir() {
  [ "$ROLE" != "app" ] || return 0
  local rc=0
  MUSIC_SILENT=0
  music_share "$MUSIC_DIR"
  case "$SHARE_KIND" in
    silent)
      MUSIC_SILENT=1
      # In the parent layout the parts start without the share and see it
      # once it is mounted again.
      if [ "$MUSIC_LAYOUT" = parent ]; then
        warn "Your music share isn't connected now. tagave starts anyway and picks it up when it's back."
      else
        warn "Your music share at $SHARE_SERVER doesn't answer. Turn the NAS on or check its cable."
      fi
      return 0 ;;
    unknown)
      # The server could not be asked, so the folder tests run with a limit.
      # shellcheck disable=SC2016 # $1 expands in the inner bash
      run_limited 10 bash -c '[ -d "$1" ] || exit 3; [ -r "$1" ] && [ -x "$1" ] || exit 4' _ "$MUSIC_DIR" || rc=$?
      case "$rc" in
        0) ok "Music folder $MUSIC_DIR" ;;
        3) die "the music folder $MUSIC_DIR does not exist. Check the path, or mount the share first." ;;
        4) die "the music folder $MUSIC_DIR is not readable." ;;
        *) warn "tagave can't tell whether the music folder $MUSIC_DIR is there: its share doesn't answer in time." ;;
      esac
      return 0 ;;
  esac
  if [ "$MUSIC_DIR" = "$INSTALL_DIR/music" ]; then
    mkdir -p "$MUSIC_DIR"
  elif [ ! -d "$MUSIC_DIR" ]; then
    die "the music folder $MUSIC_DIR does not exist. Check the path, or mount the share first."
  elif [ ! -r "$MUSIC_DIR" ] || [ ! -x "$MUSIC_DIR" ]; then
    die "the music folder $MUSIC_DIR is not readable."
  fi
  ok "Music folder $MUSIC_DIR"
}

# Both images must exist under the tag. Sets PLATFORM when they are built
# for x86-64 only and this computer is ARM: Docker then runs them emulated.
resolve_version() {
  local tag="" release=""

  VERSION="$(normalize_version "$VERSION")"
  # "latest" floats: every pull could move the install to a new release. An
  # older installer wrote it to .env. Pin it to the release running here, so
  # re-running the installer never updates by the back door (no backup, no
  # workers stopped first). Moving to a newer release is "update".
  if [ "$VERSION" = "latest" ]; then
    VERSION=""
    if [ "$VERSION_FROM_ENV_FILE" = "1" ]; then
      local running
      running="$(installed_version latest)"
      if [ -n "$running" ]; then
        VERSION="$running"
        say "  .env said 'latest'; pinning it to $running, the version this install runs now."
        say "  To move to a newer release afterwards: ./install-tagave.sh update"
      else
        warn "Could not tell which version runs here, so .env is pinned to the newest release. If an older version was running, this starts the newer one without the backup that install-tagave.sh update takes."
      fi
    fi
  fi
  # An install that recorded edge before any release existed moves to the
  # stable release once one is published; an explicit --version stays put.
  if [ "$VERSION" = "edge" ] && [ "$VERSION_FROM_ENV_FILE" = "1" ] && [ "$ROLE" != "files" ]; then
    release="$(latest_release)"
    if [ -n "$release" ]; then
      VERSION=""
      say "  A stable release is out now; moving this install from edge to it."
    fi
  fi
  if [ -z "$VERSION" ]; then
    release="${release:-$(latest_release)}"
    VERSION="$release"
  fi
  check_tag "$VERSION"

  # For tests (scripts/test-installer.sh): trust the version without asking
  # the registry, so the configuration can be checked offline.
  if [ "${TAGAVE_SKIP_IMAGE_CHECK:-0}" = "1" ]; then
    [ -n "$VERSION" ] || die "TAGAVE_SKIP_IMAGE_CHECK=1 needs --version or a release at TAGAVE_RELEASES_API"
    ok "Version $VERSION (not checked against the registry)"
    return 0
  fi

  if [ -n "$VERSION" ]; then
    tag="$VERSION"
  elif image_exists "$TAGAVE_REGISTRY/tagave-app:latest"; then
    # GitHub did not answer, but a release exists. Say plainly that this
    # install then floats with every pull until it is pinned.
    tag="latest"
    warn "Could not look up the newest release number on GitHub, so .env gets the floating tag 'latest': a later 'docker compose pull' can move this install to a new release. Pin it with: install-tagave.sh update --version X.Y.Z"
  elif image_exists "$TAGAVE_REGISTRY/tagave-app:edge"; then
    tag="edge"
    warn "No stable release is published yet, so this installs the development build (edge)."
  else
    explain_missing_image "$TAGAVE_REGISTRY/tagave-app:edge"
  fi

  local app_manifest worker_manifest
  app_manifest="$(manifest "$TAGAVE_REGISTRY/tagave-app:$tag" || true)"
  [ -n "$app_manifest" ] || explain_missing_image "$TAGAVE_REGISTRY/tagave-app:$tag"
  worker_manifest="$(manifest "$TAGAVE_REGISTRY/tagave-worker:$tag" || true)"
  [ -n "$worker_manifest" ] || explain_missing_image "$TAGAVE_REGISTRY/tagave-worker:$tag"
  if [ "$WITH_UPDATER" = "1" ] && ! image_exists "$TAGAVE_REGISTRY/tagave-updater:$tag"; then
    die "release $tag has no in-app updater image ($TAGAVE_REGISTRY/tagave-updater:$tag). Install without --with-updater, or pick a newer release."
  fi
  VERSION="$tag"
  ok "Version $VERSION"

  PLATFORM=""
  case "$(uname -m)" in
    arm64|aarch64)
      if ! printf '%s' "$app_manifest$worker_manifest" | grep -q '"arm64"'; then
        PLATFORM="linux/amd64"
        warn "This build has no ARM version yet; Docker will run the x86-64 one emulated, which is slower."
      fi
      ;;
  esac
}

fetch_compose_files() {
  step "Writing files to $INSTALL_DIR"
  mkdir -p "$INSTALL_DIR"

  # From a checkout, use the files next to this script. Piped in through
  # curl, there is no script file, so fetch them from the same ref.
  local src="" name
  if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
    src="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/deploy"
    [ -f "$src/$COMPOSE_MAIN" ] || src=""
  fi

  local ref=""
  [ -n "$src" ] || ref="$(compose_ref)"
  for name in "$COMPOSE_MAIN" "$COMPOSE_DB"; do
    if [ -n "$src" ]; then
      cp "$src/$name" "$INSTALL_DIR/$name.tmp"
    elif ! download "https://raw.githubusercontent.com/$TAGAVE_REPO/$ref/deploy/$name" "$INSTALL_DIR/$name.tmp"; then
      # A release from before the installer has no deploy/ folder.
      { [ "$ref" != "main" ] && [ -z "$TAGAVE_REF" ]; } \
        || die "could not download deploy/$name from $TAGAVE_REPO at $ref"
      warn "Release $ref has no deploy/$name; using the one from main."
      ref="main"
      download "https://raw.githubusercontent.com/$TAGAVE_REPO/main/deploy/$name" "$INSTALL_DIR/$name.tmp" \
        || die "could not download deploy/$name from $TAGAVE_REPO"
    fi
    mv "$INSTALL_DIR/$name.tmp" "$INSTALL_DIR/$name"
  done
  if [ -n "$src" ]; then
    ok "$COMPOSE_MAIN, $COMPOSE_DB (from $src)"
  else
    ok "$COMPOSE_MAIN, $COMPOSE_DB (from $ref)"
  fi

  # Keep a copy of the installer next to them, so "install-tagave.sh update"
  # and "status" work from the install folder. Written to a new file and
  # moved into place, so a copy that is running right now is not disturbed.
  local self="$INSTALL_DIR/install-tagave.sh"
  if [ -n "$src" ]; then
    cp "${BASH_SOURCE[0]}" "$self.tmp" && chmod 755 "$self.tmp" && mv "$self.tmp" "$self"
  elif download "https://raw.githubusercontent.com/$TAGAVE_REPO/$ref/install-tagave.sh" "$self.tmp" 2>/dev/null \
       && { grep -q '^run_update()' "$self.tmp" \
            || download "https://raw.githubusercontent.com/$TAGAVE_REPO/main/install-tagave.sh" "$self.tmp" 2>/dev/null; }; then
    # A release from before "update" existed gets the current installer.
    chmod 755 "$self.tmp" && mv "$self.tmp" "$self"
  else
    rm -f "$self.tmp"
  fi
}

# download URL FILE
download() {
  if command -v curl >/dev/null 2>&1; then
    case "$1" in
      file://*) curl -fsSL "$1" -o "$2" ;;
      *) curl -fsSL --retry 5 --retry-delay 2 --retry-connrefused --connect-timeout 15 --max-time 60 "$1" -o "$2" ;;
    esac
  elif command -v wget >/dev/null 2>&1; then
    wget --tries=5 --timeout=30 -qO "$2" "$1"
  else
    die "curl or wget is needed to download $1"
  fi
}

# The git ref whose deploy/ files match the images of VERSION: the release
# tag for a release, main for edge and anything else.
compose_ref() {
  local tag=""
  if [ -n "$TAGAVE_REF" ]; then printf '%s' "$TAGAVE_REF"; return 0; fi
  case "$VERSION" in
    [0-9]*.[0-9]*.[0-9]*) printf 'v%s' "$VERSION" ;;
    latest)
      tag="$(latest_release)"
      if [ -n "$tag" ]; then printf 'v%s' "$tag"; else printf 'main'; fi
      ;;
    *) printf 'main' ;;
  esac
}

# The database user and name when .env records none: "tagave" for a new
# database. A database volume that already exists without them on record was
# created by a release before 0.9, whose compose files defaulted to "liner".
default_db_name() {
  local project
  project="$(env_get COMPOSE_PROJECT_NAME "$INSTALL_DIR/.env")"
  if docker volume inspect "${project:-$PROJECT_NAME}_pgdata" >/dev/null 2>&1; then
    printf 'liner'
  else
    printf 'tagave'
  fi
}

# Decides APP_SECRET and POSTGRES_PASSWORD. Existing ones always win, except
# on a file worker explicitly told to take new ones from --from.
settle_secrets() {
  local existing="$INSTALL_DIR/.env"
  APP_SECRET="$(env_get APP_SECRET "$existing")"
  POSTGRES_PASSWORD="$(env_get POSTGRES_PASSWORD "$existing")"
  POSTGRES_USER="$(env_get POSTGRES_USER "$existing")"
  POSTGRES_DB="$(env_get POSTGRES_DB "$existing")"
  POSTGRES_USER="${POSTGRES_USER:-$(default_db_name)}"
  POSTGRES_DB="${POSTGRES_DB:-$POSTGRES_USER}"

  if [ "$ROLE" = "files" ] && [ -n "$FROM_FILE" ]; then
    local new_secret new_password new_user new_db
    new_secret="$(env_get APP_SECRET "$FROM_FILE")"
    new_password="$(env_get POSTGRES_PASSWORD "$FROM_FILE")"
    new_user="$(env_get POSTGRES_USER "$FROM_FILE")"
    new_db="$(env_get POSTGRES_DB "$FROM_FILE")"
    if [ -z "$new_secret" ] || [ -z "$new_password" ]; then
      die "$FROM_FILE has no APP_SECRET or POSTGRES_PASSWORD; copy it again from the app computer"
    fi
    if { [ -n "$APP_SECRET" ] && [ "$APP_SECRET" != "$new_secret" ]; } \
       || { [ -n "$POSTGRES_PASSWORD" ] && [ "$POSTGRES_PASSWORD" != "$new_password" ]; }; then
      [ "$REPLACE_SECRETS" = "1" ] \
        || die "$INSTALL_DIR/.env already holds different secrets than $FROM_FILE. Re-run with --replace-secrets to use the new ones (the old .env is kept as a backup)."
      warn "Replacing the secrets in .env with the ones from $FROM_FILE."
    fi
    APP_SECRET="$new_secret"
    POSTGRES_PASSWORD="$new_password"
    POSTGRES_USER="${new_user:-$POSTGRES_USER}"
    POSTGRES_DB="${new_db:-$POSTGRES_DB}"
    return 0
  fi

  if [ "$ROLE" = "files" ]; then
    if [ -z "$APP_SECRET" ] || [ -z "$POSTGRES_PASSWORD" ]; then
      die "a file worker needs the app computer's secrets: pass --from $WORKER_ENV_NAME"
    fi
    return 0
  fi

  # A database volume without a password on record means the password that
  # opens it is lost from this folder; a new one would not match it.
  if [ -z "$POSTGRES_PASSWORD" ] && docker volume inspect "${PROJECT_NAME}_pgdata" >/dev/null 2>&1; then
    die "a tagave database already exists (docker volume ${PROJECT_NAME}_pgdata) but $existing has no POSTGRES_PASSWORD. Restore the .env you installed with; the installer will not create a new password that cannot open that database."
  fi

  if [ -z "$APP_SECRET" ]; then
    APP_SECRET="$(generate_secret)" || die "generating the app secret failed"
    [ -n "$APP_SECRET" ] || die "generating the app secret failed"
    ok "Generated a new app secret"
  else
    ok "Kept the app secret already in .env"
  fi
  if [ -z "$POSTGRES_PASSWORD" ]; then
    POSTGRES_PASSWORD="$(generate_password)" || die "generating the database password failed"
    [ -n "$POSTGRES_PASSWORD" ] || die "generating the database password failed"
    ok "Generated a new database password"
  else
    ok "Kept the database password already in .env"
  fi
  settle_player_secrets
}

# The player's admin password and Navidrome's encryption key: like the app
# secret, the ones in .env always win. They stay in .env when the player is
# turned off, so turning it on again reopens the same Navidrome data. Never
# printed.
settle_player_secrets() {
  local existing="$INSTALL_DIR/.env"
  PLAYER_PASSWORD="$(env_get TAGAVE_PLAYER_PASSWORD "$existing")"
  PLAYER_ENCRYPTION_KEY="$(env_get TAGAVE_PLAYER_ENCRYPTION_KEY "$existing")"
  [ "$WITH_PLAYER" = "1" ] || return 0
  if [ -z "$PLAYER_PASSWORD" ]; then
    PLAYER_PASSWORD="$(generate_password)" || die "generating the player password failed"
    [ -n "$PLAYER_PASSWORD" ] || die "generating the player password failed"
    ok "Generated the player's admin password (TAGAVE_PLAYER_PASSWORD in .env)"
  else
    ok "Kept the player's admin password already in .env"
  fi
  if [ -z "$PLAYER_ENCRYPTION_KEY" ]; then
    PLAYER_ENCRYPTION_KEY="$(generate_password)" || die "generating the player encryption key failed"
    [ -n "$PLAYER_ENCRYPTION_KEY" ] || die "generating the player encryption key failed"
    ok "Generated the player's encryption key"
  else
    ok "Kept the player's encryption key already in .env"
  fi
}

# Writes stdin to a file readable only by the owner: created under umask 077
# next to the target, then moved into place. A previous, different version is
# kept as a private .bak copy; an identical one is left alone.
write_private() {
  local target="$1" tmp backup
  tmp="$target.tmp.$$"
  ( umask 077; cat >"$tmp" )
  chmod 600 "$tmp"
  if [ -f "$target" ]; then
    if cmp -s "$tmp" "$target"; then
      rm -f "$tmp"
      chmod 600 "$target"
      return 0
    fi
    backup="$target.bak.$(date +%Y%m%d-%H%M%S)"
    # two writes in the same second keep both earlier versions
    local n=1
    while [ -e "$backup" ]; do backup="${backup%.~*}.~$n"; n=$((n + 1)); done
    ( umask 077; cp "$target" "$backup" )
    chmod 600 "$backup"
    say "     previous $(basename "$target") saved as $(basename "$backup")"
  fi
  mv "$tmp" "$target"
}

# Settings a re-run keeps from the .env it replaces: set by hand, or renamed
# from their pre-0.9 LINER_* names. Values are written as they were.
KEPT_SETTINGS="TAGAVE_LIBRARY_ID TAGAVE_PREMIGRATE_BACKUP_KEEP TAGAVE_SKIP_PREMIGRATE_BACKUP TAGAVE_ALLOW_SCHEMA_SKEW TAGAVE_TUNNEL_URL TAGAVE_TUNNEL_USER TAGAVE_PLAYER_BIND TAGAVE_PHONE_MAX_STREAMS TAGAVE_PHONE_MAX_STREAMS_TOTAL TAGAVE_PRE_TUNNEL_URL"
carry_over_settings() {
  local file="$1" key header=0
  [ -f "$file" ] || return 0
  # and the settings of modules turned on in Settings > Modules (TAGAVE_MODULE_*)
  for key in $KEPT_SETTINGS $(grep -o '^TAGAVE_MODULE_[A-Z0-9_]*=' "$file" | tr -d '=' | sort -u); do
    grep -q "^$key=" "$file" || continue
    [ "$header" = 1 ] || { printf '\n# kept from the previous .env\n'; header=1; }
    printf '%s=%s\n' "$key" "$(env_get "$key" "$file")"
  done
}

# merge_origins EXCLUDE LIST...: the origins in the comma-separated LISTs,
# once each and in order, without a trailing slash, an empty one or EXCLUDE.
# An origin is a scheme, a host name and a port, none case-sensitive, so
# they are compared and written in lower case.
merge_origins() {
  local exclude
  exclude="$(printf '%s' "${1%/}" | tr '[:upper:]' '[:lower:]')"
  shift
  printf '%s\n' "$@" | tr ',' '\n' | tr '[:upper:]' '[:lower:]' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//; s|/*$||' \
    | awk -v ex="$exclude" 'NF && $0 != ex && !seen[$0]++' | paste -sd, - || true
}

# Modules turned on from Settings > Modules (or enable-module) stay on when
# the installer runs again: their profiles, and their compose files in
# modules/ (listed in COMPOSE_FILE). Each prints ",x" / ":x" per entry.
module_profiles() {
  local p
  [ -f "$1" ] || return 0
  for p in $(env_get COMPOSE_PROFILES "$1" | tr ',' ' '); do
    case "$p" in app|files|updater|player) ;; *) printf ',%s' "$p" ;; esac
  done
}
module_compose_files() {
  local f
  [ -f "$1" ] || return 0
  for f in $(env_get COMPOSE_FILE "$1" | tr ':' ' '); do
    case "$f" in modules/*) [ -f "$INSTALL_DIR/$f" ] && printf ':%s' "$f" ;; esac
  done
  return 0
}

write_env() {
  local env_file="$INSTALL_DIR/.env" profiles files insecure
  case "$ROLE" in
    all)   profiles="app,files"; files="$COMPOSE_MAIN" ;;
    app)   profiles="app";       files="$COMPOSE_MAIN:$COMPOSE_DB" ;;
    files) profiles="files";     files="$COMPOSE_MAIN" ;;
  esac
  if [ -z "$APP_SECRET" ] || [ -z "$POSTGRES_PASSWORD" ]; then
    die "refusing to write .env without an app secret and a database password"
  fi
  if [ "$WITH_UPDATER" = "1" ] && [ "$ROLE" != "files" ]; then profiles="$profiles,updater"; fi
  if [ "$WITH_PLAYER" = "1" ] && [ "$ROLE" = "all" ]; then profiles="$profiles,player"; fi
  profiles="$profiles$(module_profiles "$env_file")"
  files="$files$(module_compose_files "$env_file")"
  insecure="true"
  if [ "$BEHIND_HTTPS" = "1" ]; then insecure="false"; fi
  local public_url="$PUBLIC_URL" local_origin=""
  if [ "$ROLE" != "files" ]; then
    if [ -z "$public_url" ]; then public_url="http://$(detect_address):$PORT"; fi
    if [ "$public_url" != "http://localhost:$PORT" ]; then local_origin="http://localhost:$PORT"; fi
    # and the other addresses the previous .env allowed (an old https address
    # that enable-tunnel kept, or one added by hand)
    local_origin="$(merge_origins "$public_url" "$local_origin" "$(env_get ALLOWED_ORIGINS "$env_file")")"
  fi

  {
    cat <<EOF
# tagave configuration, written by install-tagave.sh.
# It holds the secrets that open your database and your stored provider
# tokens: keep a copy somewhere safe and never share it. Re-running the
# installer keeps these secrets.

# which services run on this computer (docker compose reads the first three lines)
COMPOSE_PROJECT_NAME=$PROJECT_NAME
COMPOSE_FILE=$files
COMPOSE_PROFILES=$profiles
TAGAVE_ROLE=$ROLE

# images: the release this install runs. Move it with install-tagave.sh update,
# which backs up the database first and prints how to go back.
TAGAVE_REGISTRY=$TAGAVE_REGISTRY
TAGAVE_VERSION=$VERSION

APP_SECRET=$APP_SECRET
POSTGRES_PASSWORD=$POSTGRES_PASSWORD
POSTGRES_USER=$POSTGRES_USER
POSTGRES_DB=$POSTGRES_DB

TZ='$TIMEZONE'
LOG_LEVEL=info
EOF
    if [ -n "$PLATFORM" ]; then
      printf '\n# the images of this version exist for x86-64 only\nDOCKER_DEFAULT_PLATFORM=%s\n' "$PLATFORM"
    fi
    if [ "$ROLE" != "files" ]; then
      printf '\n# web app\nTAGAVE_PORT=%s\nALLOW_INSECURE_HTTP=%s\n' "$PORT" "$insecure"
      printf '\n# the address you open tagave at: sign-in trusts it and passkeys are bound\n# to its host name (use your https name once tagave sits behind a proxy)\nPUBLIC_URL=%s\n' "$public_url"
      if [ -n "$local_origin" ]; then
        printf '# other addresses you open it at (comma separated)\nALLOWED_ORIGINS=%s\n' "$local_origin"
      fi
      if [ -n "$BACKUP_DIR" ]; then
        printf "\n# the app backs up the database here before every update that changes it,\n# and the nightly backups (Settings > Backups) go here too\nTAGAVE_BACKUP_DIR='%s'\n" "$BACKUP_DIR"
      else
        printf '\n# the app backs up the database before every update that changes it, into\n# the Docker volume "backups" with the nightly ones; set a folder here to keep\n# those backups outside Docker\n# TAGAVE_BACKUP_DIR=/path/to/backups\n'
      fi
    fi
    if [ "$WITH_UPDATER" = "1" ] && [ "$ROLE" != "files" ]; then
      printf '\n# the optional in-app updater (profile "updater" above). It holds the Docker\n# socket: see docs/security.md. Turn it off with install-tagave.sh disable-updater.\nTAGAVE_INSTALL_DIR=%s\nTAGAVE_UPDATER_URL=%s\n' "$INSTALL_DIR" "$UPDATER_URL"
    fi
    if [ "$ROLE" = "all" ] && { [ "$WITH_PLAYER" = "1" ] || [ -n "$PLAYER_PASSWORD" ]; }; then
      local player_url=""
      [ "$WITH_PLAYER" != "1" ] || player_url="$PLAYER_URL"
      printf '\n# the optional player (profile "player" above): a bundled Navidrome. The app\n# reaches it at TAGAVE_PLAYER_URL (empty: the player is off) as this user;\n# phone apps use TAGAVE_PLAYER_PORT. The password and the key stay here only.\n# Turn it off with install-tagave.sh disable-player.\n'
      printf 'TAGAVE_PLAYER_URL=%s\nTAGAVE_PLAYER_USER=%s\nTAGAVE_PLAYER_PORT=%s\nTAGAVE_PLAYER_PASSWORD=%s\nTAGAVE_PLAYER_ENCRYPTION_KEY=%s\n' \
        "$player_url" "$PLAYER_USER" "$PLAYER_PORT" "$PLAYER_PASSWORD" "$PLAYER_ENCRYPTION_KEY"
    fi
    if [ "$ROLE" = "app" ]; then
      printf '\n# database published for the file worker on the music computer\nDB_BIND=%s\nDB_PORT=%s\nTAGAVE_ADVERTISE_ADDRESS=%s\n' \
        "$DB_BIND" "$DB_PORT" "$ADVERTISE_ADDRESS"
    fi
    if [ "$ROLE" = "files" ]; then
      printf '\n# database on the app computer\nDB_HOST=%s\nDB_PORT=%s\n' "$DB_HOST" "$DB_PORT"
      if [ -n "$APP_URL" ]; then
        printf '# the web app, asked for its version by install-tagave.sh update\nTAGAVE_APP_URL=%s\n' "$APP_URL"
      fi
    fi
    if [ "$ROLE" != "app" ]; then
      local music_mode=ro
      [ "$MUSIC_WRITABLE" = 1 ] && music_mode=rw
      printf "\n# your music at /mnt/music in the file worker; rw lets tag plans write tags\nMUSIC_DIR='%s'\nTAGAVE_MUSIC_MODE=%s\n" "$MUSIC_DIR" "$music_mode"
      # Written fresh on every run: a re-run that keeps the direct layout drops them.
      if [ "$MUSIC_LAYOUT" = parent ]; then
        printf "\n# the folder above the music share is mounted (the parent layout), so tagave\n# starts while the share is off; /mnt/music links to the share inside it\nTAGAVE_MUSIC_BIND_SOURCE='%s'\nTAGAVE_MUSIC_BIND_TARGET=/mnt/.host\n" "$LAYOUT_PARENT"
        # Only an all-in-one computer runs the player.
        [ "$ROLE" != all ] || printf 'TAGAVE_PLAYER_BIND_TARGET=/host\n'
        printf "TAGAVE_MUSIC_PROPAGATION=rslave\nTAGAVE_MUSIC_NAME='%s'\n" "$LAYOUT_NAME"
        [ "$ROLE" != all ] || printf "TAGAVE_PLAYER_MUSIC_FOLDER='/host/%s'\n" "$LAYOUT_NAME"
      elif [ "$MUSIC_KEEP_DIRECT" = 1 ]; then
        printf '\n# --music-direct: always mount the music folder itself (a run with\n# --music-parent, or deleting this line, lets tagave pick again)\nTAGAVE_MUSIC_LAYOUT=direct\n'
      fi
    fi
    carry_over_settings "$env_file"
  } | write_private "$env_file"
  ok ".env (readable only by you)"

  if [ "$ROLE" = "app" ]; then
    local worker_env="$INSTALL_DIR/$WORKER_ENV_NAME"
    write_private "$worker_env" <<EOF
# tagave file worker settings, written by install-tagave.sh on the app computer.
# Copy this file to the computer that can see your music and run there:
#   ./install-tagave.sh --role files --from $WORKER_ENV_NAME --music /path/to/music
# It holds secrets: delete the copy once the file worker is installed.
DB_HOST=$ADVERTISE_ADDRESS
DB_PORT=$DB_PORT
TAGAVE_APP_URL=http://$ADVERTISE_ADDRESS:$PORT
TAGAVE_VERSION=$VERSION
APP_SECRET=$APP_SECRET
POSTGRES_PASSWORD=$POSTGRES_PASSWORD
POSTGRES_USER=$POSTGRES_USER
POSTGRES_DB=$POSTGRES_DB
EOF
    ok "$WORKER_ENV_NAME (for the music computer, readable only by you)"
  fi
}

validate_compose() {
  compose config --quiet || die "docker compose rejected the configuration in $INSTALL_DIR (see above)"
  ok "Compose configuration is valid"
}

# The file worker is useless if it cannot reach the database, so check the
# path before starting it, from inside the worker image.
check_db_reachable() {
  [ "$ROLE" = "files" ] || return 0
  step "Checking the connection to the app computer"
  compose pull --quiet worker-files || die "downloading the worker image failed (see above)."
  if compose run --rm --no-deps -T --entrypoint node worker-files -e "
      const s = require('net').connect({ host: process.argv[1], port: Number(process.argv[2]), timeout: 5000 });
      s.on('connect', () => { s.end(); process.exit(0); });
      s.on('timeout', () => process.exit(1));
      s.on('error', () => process.exit(1));
    " "$DB_HOST" "$DB_PORT" >/dev/null 2>&1; then
    ok "The database at $DB_HOST:$DB_PORT answers"
  else
    die "cannot reach the database at $DB_HOST:$DB_PORT. Check that the app computer is on, that its database listens on an address this computer can reach (DB_BIND in its .env), and that the address and port are right."
  fi
}

container_health() {
  local id
  id="$(compose ps -q "$1" 2>/dev/null || true)"
  [ -n "$id" ] || { echo "missing"; return 0; }
  docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" 2>/dev/null || echo "missing"
}

wait_for() {
  local service="$1" want="$2" seconds="$3" i=0 state
  while [ "$i" -lt "$seconds" ]; do
    state="$(container_health "$service")"
    [ "$state" = "$want" ] && return 0
    case "$state" in exited|dead|unhealthy) return 1 ;; esac
    sleep 2
    i=$((i + 2))
  done
  return 1
}

start_services() {
  step "Starting tagave"
  compose pull || die "downloading the images failed (see above). Fix that, then run this again."
  # The workers wait for the app to be healthy, so this returns once the app
  # has finished any database update (backup first, then migrations).
  if ! compose up -d; then
    [ "$ROLE" = "files" ] || compose logs --tail 40 app >&2 || true
    die "docker compose could not start tagave. The log above says why; fix it and run this again."
  fi

  if [ "$ROLE" != "files" ]; then
    say "  Waiting for the web app (the first start sets up the database)..."
    if wait_for app healthy 600; then
      ok "Web app is up"
    else
      compose logs --tail 40 app >&2 || true
      die "the web app did not become healthy. The log above says why; fix it and run the installer again."
    fi
  fi

  local worker
  for worker in worker-identify worker-files; do
    case "$ROLE:$worker" in app:worker-files|files:worker-identify) continue ;; esac
    wait_for_worker "$worker"
  done
  [ "$ROLE" = "app" ] || check_music_visible
  if [ "$WITH_PLAYER" = "1" ] && [ "$ROLE" = "all" ]; then wait_for_player || true; fi
}

# The player answers its health check once it listens; its first scan of the
# library goes on in the background and is not waited for. Returns 1 (after
# a warning and the log) when it does not come up.
wait_for_player() {
  say "  Waiting for the player..."
  if wait_for player healthy 180; then
    ok "The player is up (its first scan of your library runs in the background)"
    return 0
  fi
  compose logs --tail 20 player >&2 || true
  warn "The player did not become healthy. tagave itself runs; the log above says why the player does not. Check it with: docker compose logs player"
  return 1
}

# Docker on macOS (Docker Desktop, colima) runs containers in a VM and only
# sees the host folders it shares with that VM; colima shares only $HOME by
# default. A folder outside those is mounted as an empty directory without
# any error, and every scan then finds nothing. Compare the two sides.
check_music_visible() {
  local host_entry inside rc=0
  # A silent share was not looked at, and a find that runs out of time
  # cannot tell either way: no warning then.
  [ "$MUSIC_SILENT" != "1" ] || return 0
  host_entry="$(run_limited 10 find "$MUSIC_DIR" -mindepth 1 -maxdepth 1 2>/dev/null)" || rc=$?
  [ "$rc" != 124 ] || return 0
  host_entry="${host_entry%%$'\n'*}"
  [ -n "$host_entry" ] || return 0
  rc=0
  # The slash: in the parent layout /mnt/music is a link, and find does not
  # follow a link it is given as its start.
  inside="$(run_limited 10 compose exec -T worker-files find /mnt/music/ -mindepth 1 -maxdepth 1 2>/dev/null)" || rc=$?
  [ "$rc" != 124 ] || return 0
  if [ -n "$inside" ]; then
    ok "The file worker can see your music"
    return 0
  fi
  warn "The file worker sees an empty /mnt/music, but $MUSIC_DIR has files in it."
  say "  Docker is not sharing that folder with its virtual machine, so scans will find nothing."
  if [ "$(uname -s)" = "Darwin" ]; then
    say "  Move the music under your home folder ($HOME), or add the folder to Docker's"
    say "  shared folders (Docker Desktop: Settings > Resources > File sharing;"
    say "  colima: the mounts list in ~/.colima/default/colima.yaml, then colima restart)."
  else
    say "  Check that the folder is not on a mount Docker cannot see (a rootless or snap Docker"
    say "  only sees some paths)."
  fi
  say "  Then run this installer again."
}

# A worker has no health endpoint; it logs "worker ready" once connected and
# restarts in a loop when it cannot get there (wrong password, bad secret).
wait_for_worker() {
  local worker="$1" i=0 id restarts logs
  say "  Waiting for $worker to connect..."
  while [ "$i" -lt 120 ]; do
    id="$(compose ps -q "$worker" 2>/dev/null || true)"
    logs="$(compose logs --no-log-prefix "$worker" 2>/dev/null || true)"
    case "$logs" in *'"msg":"worker ready"'*) ok "$worker is connected"; return 0 ;; esac
    restarts="$( [ -n "$id" ] && docker inspect --format '{{.RestartCount}}' "$id" 2>/dev/null || echo 0)"
    if [ "${restarts:-0}" -gt 0 ]; then
      compose logs --tail 20 "$worker" >&2 || true
      case "$logs" in
        *'will not run:'*)
          die "$worker is older than the database: a newer app has already updated it. Install the same TAGAVE_VERSION as the app computer here and run this again." ;;
        *'password authentication failed'*)
          die "the database refused $worker's password. On a split install, $WORKER_ENV_NAME must come from the app install this worker joins." ;;
      esac
      die "$worker keeps restarting. The log above says why."
    fi
    sleep 3
    i=$((i + 3))
  done
  compose logs --tail 20 "$worker" >&2 || true
  die "$worker did not connect within two minutes. The log above says why."
}

show_summary() {
  step "Done"
  local addr
  addr="$(detect_address)"
  case "$ROLE" in
    all|app)
      say "  Open tagave:    http://localhost:$PORT"
      if [ "$addr" != "localhost" ]; then say "  From elsewhere: http://$addr:$PORT"; fi
      say ""
      say "  The first visit creates your account. If it asks for a setup code,"
      say "  ./install-tagave.sh status shows it. When it asks for a scan root,"
      if [ "$ROLE" = "all" ]; then
        say "  enter /mnt/music: that is $MUSIC_DIR as the file worker sees it."
      else
        say "  enter /mnt/music: that is the music folder on the music computer."
      fi
      ;;
  esac
  if [ "$ROLE" = "app" ]; then
    say ""
    say "  Next, on the computer that can see your music:"
    say "    1. Copy $INSTALL_DIR/$WORKER_ENV_NAME there (it holds secrets; delete it afterwards)."
    say "    2. Run:  install-tagave.sh --role files --from $WORKER_ENV_NAME --music /path/to/music"
    say "  The database now listens on $DB_BIND port $DB_PORT."
    say "  On Linux a firewall rule does not cover it (Docker opens published ports"
    say "  past ufw and firewalld); docs/install.md shows how to limit it."
    say "  Until the file worker runs, scans wait in the queue."
  fi
  if [ "$ROLE" = "files" ]; then
    say "  The file worker is connected to $DB_HOST. Scans started in the app now run here,"
    say "  reading $MUSIC_DIR (the scan root /mnt/music)."
  fi
  say ""
  say "  In $INSTALL_DIR:"
  say "    docker compose ps                   what is running"
  say "    docker compose logs -f              live logs"
  if [ "$ROLE" != "files" ]; then
    say "    docker compose exec app node packages/doctor/dist/cli.js doctor    full health check"
    say "    docker compose exec app node packages/doctor/dist/cli.js backup    back up the database"
  fi
  say ""
  say "  This install runs tagave $VERSION, pinned in .env. To check for and move to a new release,"
  say "  in $INSTALL_DIR:"
  say "    ./install-tagave.sh status          version, health, and whether a release is out"
  say "    ./install-tagave.sh update          back up, update, check health (run it on every computer)"
  say ""
  if [ "$WITH_PLAYER" = "1" ] && [ "$ROLE" = "all" ] && [ -n "$(public_url_of "$INSTALL_DIR/.env")" ]; then
    say "  The player (Navidrome) is on."
    say_phone_access "$(public_url_of "$INSTALL_DIR/.env")"
    say "  Its first scan of your library is running; on a large library over NFS it can"
    say "  take hours. Turn the player off with ./install-tagave.sh disable-player."
    say ""
  elif [ "$WITH_PLAYER" = "1" ] && [ "$ROLE" = "all" ]; then
    say "  The player (Navidrome) is on. Phone apps connect to http://$addr:$PLAYER_PORT"
    say "  with the user admin and the password TAGAVE_PLAYER_PASSWORD in .env (or a user"
    say "  you create in Navidrome's web page at that address). Its first scan of your"
    say "  library is running; on a large library over NFS it can take hours."
    say "  Keep that port inside your network or VPN. Turn the player off with"
    say "  ./install-tagave.sh disable-player."
    say ""
  elif [ "$ROLE" = "all" ]; then
    say "  To play your albums in tagave, add the optional player: ./install-tagave.sh enable-player"
    say ""
  fi
  if [ "$WITH_UPDATER" = "1" ] && [ "$ROLE" != "files" ]; then
    say "  The in-app updater is on: Settings > Updates can install a new release. It holds the"
    say "  Docker socket; turn it off with ./install-tagave.sh disable-updater."
  elif [ "$ROLE" != "files" ]; then
    say "  To update from Settings > Updates instead, add the optional updater: ./install-tagave.sh enable-updater"
  fi
  say ""
  say "  Keep a copy of $INSTALL_DIR/.env somewhere safe: without it the database cannot be opened."
}

main() {
  say "${C_BOLD}tagave installer${C_OFF}"
  check_value "install directory" "$INSTALL_DIR"
  case "$INSTALL_DIR" in /*) ;; *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;; esac

  MANIFEST_ERR_FILE="$(mktemp "${TMPDIR:-/tmp}/tagave-manifest.XXXXXX")"
  trap cleanup_temps EXIT

  check_prerequisites
  # An install is here: is it running? Before anything is written. Not with
  # --no-start or --dry-run, which ask to start nothing.
  if [ "$NO_START" != "1" ] && [ "$DRY_RUN" != "1" ] \
     && [ -f "$INSTALL_DIR/.env" ] && [ -f "$INSTALL_DIR/$COMPOSE_MAIN" ]; then
    check_existing_install
  fi
  if [ "$REPAIR" = "1" ] && { [ "$NO_START" = "1" ] || [ "$DRY_RUN" = "1" ]; }; then
    warn "--repair does nothing with --no-start or --dry-run."
  fi
  collect_answers
  # Before check_music_dir: a silent share stops the install only in the
  # direct layout.
  pick_music_layout
  advise_mount_options
  check_music_dir
  resolve_version
  # A signed manifest that does not check out stops here, before anything is written.
  check_release "$VERSION" || true
  fetch_compose_files
  [ ! -f "$INSTALL_DIR/.env" ] || migrate_install_env
  settle_secrets
  write_env
  apply_release_pins "$VERSION"
  validate_compose

  # In the direct layout starting would bind the dead share, and the parts
  # would hang on it. The parent layout binds a local folder and starts.
  if [ "$MUSIC_SILENT" = "1" ] && [ "$MUSIC_LAYOUT" != parent ] && [ "$NO_START" != "1" ]; then
    step "Configuration written; nothing started"
    say "tagave starts once the share answers: run the installer again then."
    return 0
  fi

  if [ "$NO_START" = "1" ]; then
    step "Configuration written; nothing started (--no-start)"
    say "  Start it with:  cd $INSTALL_DIR && docker compose up -d"
    return 0
  fi

  check_db_reachable
  start_services
  show_summary
}

# ---------------------------------------------------------------------------
# update and status
# ---------------------------------------------------------------------------

CURRENT=""        # TAGAVE_VERSION in .env before the update
FROM_VERSION=""   # the release running before the update: CURRENT, or what
                  # runs now when CURRENT floats (latest, edge); empty if unknown
TARGET=""         # the version the update moves to
UPDATE_BACKUP_DIR=""     # this update's copy of the configuration and database
NEW_APP_STARTED=0 # the new app has started, so it may have changed the database
PLAYER_IMAGE_BEFORE=""  # the player's image before the update (empty: no player here)
PLAYER_IMAGE_AFTER=""   # and with the new compose files
PLAYER_SNAPSHOT=0       # the player's data was copied to /data/snapshots/pre-update

# Same as compose, but keeps stdin (for feeding a dump to pg_restore).
compose_in() { (cd "$INSTALL_DIR" && docker compose "$@"); }

# Reads what an earlier install wrote to .env.
load_install() {
  local env_file="$INSTALL_DIR/.env"
  [ -f "$env_file" ] \
    || die "no tagave install in $INSTALL_DIR (it has no .env). Pass --dir with the folder you installed to."
  ROLE="$(env_get TAGAVE_ROLE "$env_file")"
  case "$ROLE" in all|app|files) ;; *) die "$env_file has no TAGAVE_ROLE; run the installer once to record it." ;; esac
  CURRENT="$(env_get TAGAVE_VERSION "$env_file")"
  local registry
  registry="$(env_get TAGAVE_REGISTRY "$env_file")"
  [ -z "$registry" ] || TAGAVE_REGISTRY="$registry"
  PORT="$(env_get TAGAVE_PORT "$env_file")"
  DB_HOST="$(env_get DB_HOST "$env_file")"
  [ -n "$APP_URL" ] || APP_URL="$(env_get TAGAVE_APP_URL "$env_file")"
  if [ "$ROLE" = "files" ] && [ -z "$APP_URL" ] && [ -n "$DB_HOST" ]; then
    APP_URL="http://$DB_HOST:3100"
  fi
  APP_URL="${APP_URL%/}"
}

check_docker() {
  command -v docker >/dev/null 2>&1 || die "Docker is not installed."
  local rc=0
  run_limited "$DOCKER_WAIT" docker info >/dev/null 2>&1 || rc=$?
  [ "$rc" != 124 ] || docker_silent
  [ "$rc" = 0 ] \
    || die "Docker is installed but not reachable. Start Docker, or add your user to the docker group, then run this again."
}

# has_service NAME: the active compose configuration has service NAME. (grep
# reads all of it: with -q it could stop early and, under pipefail, fail the
# pipeline when compose gets SIGPIPE.)
has_service() { compose config --services 2>/dev/null | grep -x "$1" >/dev/null; }

# The worker services this computer runs, one per line.
local_workers() { compose config --services 2>/dev/null | grep '^worker-' || true; }

# Asks the running app, from inside its container, for its version and
# health. Sets P_VERSION P_STATUS P_DB P_MIG P_BUILDS ("-" when unknown);
# P_BUILDS is the Build Versions check: pass when the app and every live
# worker run the same build.
PROBE_JS='const get=(p)=>fetch("http://127.0.0.1:3000/api/v1/"+p).then((r)=>r.json()).catch(()=>({}));
Promise.all([get("version"),get("health")]).then(([v,h])=>{
  const b=(h.checks||[]).find((c)=>c.id==="versions");
  console.log([v.version||"-",h.status||"down",h.database||"-",h.migrations||"-",b?b.status:"-"].join(" "));
});'
probe_app() {
  local out
  out="$(compose exec -T app node -e "$PROBE_JS" 2>/dev/null | tail -n 1 || true)"
  [ -n "$out" ] || out="- down - - -"
  read -r P_VERSION P_STATUS P_DB P_MIG P_BUILDS <<<"$out"
}

# local_image_version SERVICE IMAGE: the release the local container of
# SERVICE (or, when there is none, the local IMAGE) was built as, from its
# TAGAVE_BUILD_VERSION (LINER_VERSION in images before 0.9). Prints nothing
# when unknown.
local_image_version() {
  local id ref out
  id="$(compose ps -q "$1" 2>/dev/null | head -n 1 || true)"
  ref="${id:-$2}"
  out="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$ref" 2>/dev/null \
    | sed -n 's/^TAGAVE_BUILD_VERSION=\(..*\)/\1/p; s/^LINER_VERSION=\(..*\)/\1/p' | head -n 1 || true)"
  if is_release "$out"; then printf '%s' "$out"; fi
}

# installed_version TAG: the release this install runs now (the app's own
# answer, or the version its local image was built as), for when .env names
# the floating TAG. Prints nothing when it cannot tell.
installed_version() {
  local tag="$1" registry out=""
  [ -f "$INSTALL_DIR/.env" ] || return 0
  registry="$(env_get TAGAVE_REGISTRY "$INSTALL_DIR/.env")"
  registry="${registry:-$TAGAVE_REGISTRY}"
  if [ "$ROLE" = "files" ]; then
    out="$(local_image_version worker-files "$registry/tagave-worker:$tag")"
  else
    probe_app
    if is_release "$P_VERSION"; then
      out="$P_VERSION"
    else
      out="$(local_image_version app "$registry/tagave-app:$tag")"
    fi
  fi
  printf '%s' "$out"
}

# Sets FROM_VERSION: CURRENT when it is a release, otherwise the release that
# runs now (a roll back to "latest" would pull the newest release, not the old
# one). When that is unknown too, a roll back cannot name the version to go
# back to, so the update only goes ahead with --yes.
settle_from_version() {
  FROM_VERSION="$CURRENT"
  if is_release "$CURRENT"; then return 0; fi
  FROM_VERSION="$(installed_version "${CURRENT:-latest}")"
  if [ -n "$FROM_VERSION" ]; then
    say "  .env says '${CURRENT:-nothing}', which is not a fixed release; the version running here is $FROM_VERSION."
    return 0
  fi
  warn "Cannot tell which version runs here: .env says '${CURRENT:-nothing}', and neither the running app nor the local image names a release. The roll back printed afterwards could then not name the version to go back to."
  [ "$ASSUME_YES" = "1" ] \
    || die "start tagave (docker compose up -d) so the update can read its version and try again, or re-run with --yes to update anyway."
}

# The version the app computer reports over the network (music computer).
remote_app_version() {
  [ -n "$APP_URL" ] || return 0
  fetch_text "$APP_URL/api/v1/version" | sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' | head -n 1
}

# The Build Versions status the app computer reports (pass, warn, ...).
remote_builds_status() {
  [ -n "$APP_URL" ] || return 0
  fetch_text "$APP_URL/api/v1/health" | tr -d '\n' \
    | sed -n 's/.*"id": *"versions"[^}]*"status": *"\([a-z]*\)".*/\1/p' | head -n 1
}

confirm() {
  local answer=""
  [ "$ASSUME_YES" != "1" ] || return 0
  [ -n "$TTY" ] || die "there is no terminal to ask on. Re-run with --yes to go ahead."
  printf '%s [y/N]: ' "$1" >"$TTY"
  IFS= read -r answer <"$TTY" || answer=""
  case "$answer" in
    y|Y|yes|Yes|YES) return 0 ;;
  esac
  say "  Nothing changed."
  exit 0
}

# set_env_version FILE VERSION: rewrites TAGAVE_VERSION, keeping the file private.
set_env_version() { set_env_key "$1" TAGAVE_VERSION "$2"; }

# set_env_key FILE KEY VALUE: rewrites (or appends) KEY=VALUE, keeping the
# file private. VALUE must not contain | or a newline.
set_env_key() {
  local file="$1" key="$2" value="$3"
  [ -f "$file" ] || return 0
  if grep -q "^$key=" "$file"; then
    sed "s|^$key=.*|$key=$value|" "$file" | write_private "$file" >/dev/null
  else
    { cat "$file"; printf '%s=%s\n' "$key" "$value"; } | write_private "$file" >/dev/null
  fi
}

# ---------------------------------------------------------------------------
# Settings from before 0.9
#
# Releases before 0.9 (when the project was called liner) named some settings
# LINER_*. The compose files read the old names as a fallback until 0.10;
# the installer renames them in .env as soon as the compose files in the
# install folder read the new ones. Drop this section in 0.10.
# ---------------------------------------------------------------------------

# legacy_env_target KEY: the name a pre-0.9 LINER_* setting has now.
legacy_env_target() {
  case "$1" in
    # TAGAVE_VERSION is the image tag, so the build's version got its own name
    LINER_VERSION) printf 'TAGAVE_BUILD_VERSION' ;;
    # TAGAVE_BACKUP_DIR is the host folder for the backups; the app's own
    # setting for the folder inside its container is BACKUP_DIR
    LINER_BACKUP_DIR) printf 'BACKUP_DIR' ;;
    *) printf 'TAGAVE_%s' "${1#LINER_}" ;;
  esac
}

# migrate_legacy_env FILE: renames every LINER_* key in FILE to its new name,
# keeping the value. When the new name is already set, it wins and the old
# line goes. The previous file is kept as a private .bak copy. Prints key
# names only, never values.
migrate_legacy_env() {
  local file="$1" keys present key new tmp line notes=""
  [ -f "$file" ] || return 0
  keys="$(grep -oE '^LINER_[A-Z0-9_]+=' "$file" | tr -d '=' | sort -u || true)"
  [ -n "$keys" ] || return 0
  present="$(grep -oE '^[A-Za-z_][A-Za-z0-9_]*=' "$file" | tr -d '=' || true)"
  for key in $keys; do
    new="$(legacy_env_target "$key")"
    if printf '%s\n' "$present" | grep -qx "$new"; then
      notes="$notes $key (dropped: $new is set)"
    else
      notes="$notes $key->$new"
    fi
  done
  tmp="$file.migrate.$$"
  ( umask 077; : >"$tmp" )
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      LINER_*=*)
        key="${line%%=*}"
        new="$(legacy_env_target "$key")"
        printf '%s\n' "$present" | grep -qx "$new" || printf '%s=%s\n' "$new" "${line#*=}" >>"$tmp"
        ;;
      *) printf '%s\n' "$line" >>"$tmp" ;;
    esac
  done <"$file"
  write_private "$file" <"$tmp"
  rm -f "$tmp"
  ok "Renamed the pre-0.9 settings in $(basename "$file"):$notes"
}

# pin_db_names FILE: an .env without POSTGRES_USER or POSTGRES_DB left them to
# the compose defaults, which were "liner" before 0.9 and are "tagave" now.
# Records the names the existing database container was created with, so the
# new defaults never point the app at a database that does not exist.
pin_db_names() {
  local file="$1" id envs user db
  [ -f "$file" ] || return 0
  if grep -q '^POSTGRES_USER=' "$file" && grep -q '^POSTGRES_DB=' "$file"; then return 0; fi
  id="$(compose ps -aq postgres 2>/dev/null | head -n 1 || true)"
  [ -n "$id" ] || return 0
  envs="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$id" 2>/dev/null || true)"
  user="$(printf '%s\n' "$envs" | sed -n 's/^POSTGRES_USER=//p' | head -n 1)"
  db="$(printf '%s\n' "$envs" | sed -n 's/^POSTGRES_DB=//p' | head -n 1)"
  [ -n "$user" ] || return 0
  db="${db:-$user}"
  grep -q '^POSTGRES_USER=' "$file" || set_env_key "$file" POSTGRES_USER "$user"
  grep -q '^POSTGRES_DB=' "$file" || set_env_key "$file" POSTGRES_DB "$db"
  ok "POSTGRES_USER=$user and POSTGRES_DB=$db in $(basename "$file"): the names the database was created with"
}

# migrate_install_env: both of the above for this install's env files, once
# its compose files read the new names (an older compose.yml still reads
# LINER_LIBRARY_ID from .env, so its .env is left as it is).
migrate_install_env() {
  grep -q 'TAGAVE_LIBRARY_ID' "$INSTALL_DIR/$COMPOSE_MAIN" 2>/dev/null || return 0
  migrate_legacy_env "$INSTALL_DIR/.env"
  migrate_legacy_env "$INSTALL_DIR/$WORKER_ENV_NAME"
  if [ "$ROLE" != "files" ]; then pin_db_names "$INSTALL_DIR/.env"; fi
}

# The image the player service runs with the compose files and .env as they
# are now; nothing when the active profiles have no player. (Naming a service
# in "config --images" includes it even outside the active profiles, so the
# service list is checked first.)
player_image() {
  has_service player || return 0
  compose config --images player 2>/dev/null | head -n 1 || true
}

# Run inside the player's volume: copies Navidrome's data folder (its SQLite
# database) to /data/snapshots/pre-update, replacing an older copy. Prints
# "saved", or "none" when the player has never started.
PLAYER_SNAPSHOT_SH='set -e
if [ ! -d /data/navidrome ]; then echo none; exit 0; fi
rm -rf /data/snapshots/pre-update
mkdir -p /data/snapshots
cp -a /data/navidrome /data/snapshots/pre-update
echo saved'

# Navidrome updates its database forward only, so before a new player image
# starts, stop the player and copy its data; a roll back puts the copy back.
snapshot_player() {
  local out
  say "  The player moves from $PLAYER_IMAGE_BEFORE to $PLAYER_IMAGE_AFTER. Navidrome changes its"
  say "  database only forward, so it is copied first."
  compose stop player || die "could not stop the player (see above)."
  out="$(compose run --rm --no-deps -T --entrypoint sh player -c "$PLAYER_SNAPSHOT_SH" | tail -n 1)" \
    || die "copying the player's data failed (see above)."
  case "$out" in
    saved) PLAYER_SNAPSHOT=1; ok "Player data copied to /data/snapshots/pre-update in its volume" ;;
    none)  ok "The player has no data yet; nothing to copy" ;;
    *)     die "copying the player's data did not finish (it said: ${out:-nothing})." ;;
  esac
}

# Copies the configuration this update is about to change, so a roll back can
# put it back as it was.
save_configuration() {
  local name file
  UPDATE_BACKUP_DIR="$INSTALL_DIR/backups/pre-update-${FROM_VERSION:-unknown}-$(date -u +%Y%m%d-%H%M%S)"
  ( umask 077; mkdir -p "$UPDATE_BACKUP_DIR" )
  chmod 700 "$INSTALL_DIR/backups" "$UPDATE_BACKUP_DIR"
  for name in .env "$WORKER_ENV_NAME" "$COMPOSE_MAIN" "$COMPOSE_DB"; do
    [ ! -f "$INSTALL_DIR/$name" ] || cp -p "$INSTALL_DIR/$name" "$UPDATE_BACKUP_DIR/$name"
  done
  # A saved .env that says "latest" would roll forward, not back: pin the
  # release that runs now in the copy.
  if [ -n "$FROM_VERSION" ] && [ "$FROM_VERSION" != "$CURRENT" ]; then
    for name in .env "$WORKER_ENV_NAME"; do
      file="$UPDATE_BACKUP_DIR/$name"
      [ -f "$file" ] || continue
      if grep -q '^TAGAVE_VERSION=' "$file"; then
        ( umask 077; sed "s/^TAGAVE_VERSION=.*/TAGAVE_VERSION=$FROM_VERSION/" "$file" >"$file.tmp" )
      else
        ( umask 077; { cat "$file"; printf 'TAGAVE_VERSION=%s\n' "$FROM_VERSION"; } >"$file.tmp" )
      fi
      chmod 600 "$file.tmp"
      mv "$file.tmp" "$file"
    done
    say "     the saved .env pins TAGAVE_VERSION=$FROM_VERSION (it said '${CURRENT:-nothing}')"
  fi
  ok "Configuration saved to $UPDATE_BACKUP_DIR"
}

# A pg_dump in custom format, taken by the database container itself (its
# pg_dump always matches the server), then read back with pg_restore --list.
# Cover thumbnails are left out, as in every app backup: worker-files rebuilds
# them after a restore (the table comes back empty). The provider cache stays
# in: this dump is a roll back point, and the older version should not start
# with a cold cache (AcoustID is slow to refill).
backup_database() {
  local dump="$UPDATE_BACKUP_DIR/database.pgdump" entries size
  if [ "$(container_health postgres)" != "healthy" ]; then
    compose up -d postgres || die "could not start the database to back it up (see above). Nothing was changed."
    wait_for postgres healthy 90 || die "the database did not start, so it could not be backed up. Nothing was changed."
  fi
  say "  Backing up the database (this can take a while on a large library)..."
  # shellcheck disable=SC2016 # $POSTGRES_USER and $POSTGRES_DB expand inside the container
  if ! ( umask 077; compose exec -T postgres sh -c 'pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB" --exclude-table-data=public.cover_thumbs' >"$dump" ); then
    die "the database backup failed (see above). Nothing was changed."
  fi
  entries="$(compose_in exec -T postgres pg_restore --list <"$dump" 2>/dev/null | grep -vc '^;' || true)"
  [ "${entries:-0}" -gt 0 ] || die "the backup at $dump could not be read back. Nothing was changed."
  size="$(du -h "$dump" | awk '{print $1}')"
  ok "Database backed up to $dump ($size, $entries entries)"
}

# Keeps the database dump of the newest UPDATE_DUMPS_KEEP pre-update-* folders
# in backups/ (this update's included) and deletes the dumps in older ones.
# The .env and compose copies stay in every folder: they are small, and a roll
# back to that version needs them. Only a database.pgdump that is a plain file
# in a folder named pre-update-<version>-<date>-<time> is ever deleted.
UPDATE_DUMPS_KEEP=3
prune_update_dumps() {
  local dir="$INSTALL_DIR/backups" folder name stamp dump kept=0 removed=0 freed=0 size
  [ -d "$dir" ] || return 0
  while IFS="$(printf '\t')" read -r stamp folder; do
    [ -n "$folder" ] || continue
    kept=$((kept + 1))
    [ "$kept" -gt "$UPDATE_DUMPS_KEEP" ] || continue
    [ "$folder" != "$UPDATE_BACKUP_DIR" ] || continue
    dump="$folder/database.pgdump"
    size="$(du -k "$dump" 2>/dev/null | awk '{print $1}')"
    if rm -f -- "$dump"; then
      removed=$((removed + 1))
      freed=$((freed + ${size:-0}))
    fi
  done <<EOF_DUMPS
$(for folder in "$dir"/pre-update-*; do
    if [ ! -d "$folder" ] || [ -L "$folder" ]; then continue; fi
    name="${folder##*/}"
    stamp="$(printf '%s\n' "$name" | sed -n 's/^pre-update-.*-\([0-9]\{8\}-[0-9]\{6\}\)$/\1/p')"
    [ -n "$stamp" ] || continue
    if [ ! -f "$folder/database.pgdump" ] || [ -L "$folder/database.pgdump" ]; then continue; fi
    printf '%s\t%s\n' "$stamp" "$folder"
  done | sort -r)
EOF_DUMPS
  [ "$removed" -eq 0 ] || ok "Removed $removed older pre-update database backup(s) ($((freed / 1024)) MB); kept the newest $UPDATE_DUMPS_KEEP and every saved .env and compose file"
}

# Prints, as commands to paste, how to go back to CURRENT.
print_rollback() {
  local rel workers
  [ -n "$UPDATE_BACKUP_DIR" ] || return 0
  rel="${UPDATE_BACKUP_DIR#"$INSTALL_DIR"/}"
  workers="$(local_workers | tr '\n' ' ')"
  say ""
  say "${C_BOLD}How to roll back to ${FROM_VERSION:-the previous version}${C_OFF}"
  say "  cd $INSTALL_DIR"
  if [ -z "$FROM_VERSION" ]; then
    say "  # the version from before the update is unknown: after copying .env back,"
    say "  # set TAGAVE_VERSION in it to that version (not latest) before 'docker compose pull'"
  fi
  if [ "$ROLE" = "files" ]; then
    say "  cp -p $rel/.env $rel/*.yml ."
    say "  docker compose pull && docker compose up -d"
    return 0
  fi
  if [ "$NEW_APP_STARTED" = "1" ]; then
    if [ "$ROLE" = "app" ]; then
      say "  # first, on the music computer: docker compose stop worker-files"
    fi
    if [ "$PLAYER_SNAPSHOT" = "1" ]; then
      say "  docker compose stop app ${workers% } player"
    else
      say "  docker compose stop app ${workers% }"
    fi
    say "  cp -p $rel/.env $rel/*.yml ."
    [ ! -f "$UPDATE_BACKUP_DIR/$WORKER_ENV_NAME" ] || say "  cp -p $rel/$WORKER_ENV_NAME ."
    say "  # put the database back as it was before the update"
    # shellcheck disable=SC2016 # printed for the user to paste, not run here
    say '  docker compose exec -T postgres sh -c '\''dropdb -U "$POSTGRES_USER" --force "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'\'''
    # shellcheck disable=SC2016
    say '  docker compose exec -T postgres sh -c '\''pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --exit-on-error'\'' < '"$rel/database.pgdump"
    if [ "$PLAYER_SNAPSHOT" = "1" ]; then
      say "  # put the player's data back as it was before the update; the copy the new"
      say "  # Navidrome changed is kept in /data/snapshots/rolled-back-DATE in its volume"
      # shellcheck disable=SC2016 # printed for the user to paste, not run here
      say '  docker compose run --rm --no-deps -T --entrypoint sh player -c '\''mv /data/navidrome /data/snapshots/rolled-back-$(date +%Y%m%d-%H%M%S) && cp -a /data/snapshots/pre-update /data/navidrome'\'''
    elif [ -n "$PLAYER_IMAGE_BEFORE" ]; then
      say "  # the player's Navidrome version did not change, so its data needs nothing restored"
    fi
    say "  docker compose pull && docker compose up -d"
  else
    say "  # the new version never started, so the database (and the player's data) is unchanged"
    say "  cp -p $rel/.env $rel/*.yml ."
    [ ! -f "$UPDATE_BACKUP_DIR/$WORKER_ENV_NAME" ] || say "  cp -p $rel/$WORKER_ENV_NAME ."
    say "  docker compose pull && docker compose up -d"
  fi
  if [ "$ROLE" = "app" ]; then
    say "  # then, on the music computer: install-tagave.sh update (it follows the app)"
  fi
  say "  More in docs/operations.md, section Roll back."
}

# Checks that both images exist under TARGET.
check_target_images() {
  if [ "${TAGAVE_SKIP_IMAGE_CHECK:-0}" = "1" ]; then return 0; fi
  image_exists "$TAGAVE_REGISTRY/tagave-worker:$TARGET" || explain_missing_image "$TAGAVE_REGISTRY/tagave-worker:$TARGET"
  if [ "$ROLE" != "files" ]; then
    image_exists "$TAGAVE_REGISTRY/tagave-app:$TARGET" || explain_missing_image "$TAGAVE_REGISTRY/tagave-app:$TARGET"
  fi
}

# Waits until the new app answers with TARGET, its database and migration
# checks pass, and (when every worker runs here) the workers report its build.
wait_for_update_health() {
  local limit="${TAGAVE_HEALTH_TIMEOUT:-300}" i=0
  say "  Waiting for tagave $TARGET to report healthy (old worker heartbeats clear within two minutes)..."
  while :; do
    probe_app
    if [ "$P_STATUS" = "ok" ] && [ "$P_DB" != "error" ] && [ "$P_MIG" = "ok" ] \
       && { ! is_release "$TARGET" || [ "$P_VERSION" = "$TARGET" ]; }; then
      # On a split install the file worker updates later, on its own computer.
      if [ "$ROLE" = "app" ] || [ "$P_BUILDS" = "pass" ]; then return 0; fi
    fi
    [ "$i" -lt "$limit" ] || break
    sleep 3
    i=$((i + 3))
  done
  warn "Last answer from the app: version $P_VERSION, health $P_STATUS, database $P_DB, migrations $P_MIG, worker builds $P_BUILDS"
  return 1
}

# TARGET already runs here; only .env may still float. Pins it, restarts nothing.
pin_in_place() {
  if [ "$CURRENT" = "$TARGET" ]; then
    ok "Already on $TARGET; nothing to do."
    return 0
  fi
  if [ "$DRY_RUN" = "1" ]; then
    say "  $TARGET already runs here; the update would only pin TAGAVE_VERSION=$TARGET in .env."
    say "  Dry run: nothing changed."
    return 0
  fi
  lock_update
  set_env_version "$INSTALL_DIR/.env" "$TARGET"
  set_env_version "$INSTALL_DIR/$WORKER_ENV_NAME" "$TARGET"
  apply_release_pins "$TARGET"
  ok "$TARGET already runs here; pinned TAGAVE_VERSION=$TARGET in .env (it said '${CURRENT:-nothing}'), so a pull stays on it."
}

# How many file workers checked in over the last 90 seconds. Workers delete
# their heartbeat when they stop, so a fresh one serving the scan queues is a
# file worker that still runs. Prints nothing when the database cannot tell.
FILE_WORKER_SQL="select count(*) from worker_heartbeats where seen_at > now() - interval '90 seconds' and info->'queues' ? 'scan.root';"
live_file_workers() {
  # shellcheck disable=SC2016 # $POSTGRES_USER and $POSTGRES_DB expand inside the container
  printf '%s\n' "$FILE_WORKER_SQL" \
    | compose_in exec -T postgres sh -c 'psql -X -q -tA -U "$POSTGRES_USER" -d "$POSTGRES_DB"' 2>/dev/null \
    | tr -dc '0-9' || true
}

# On a split install the file worker runs on the music computer, out of this
# script's reach. Left running, it would run old code against the changed
# database, and whatever it writes after the backup is lost on a roll back.
check_remote_file_worker() {
  local live answer
  [ "$(container_health postgres)" = "healthy" ] || return 0
  while :; do
    live="$(live_file_workers)"
    { [ -n "$live" ] && [ "$live" -gt 0 ]; } || return 0
    warn "The file worker on the music computer is still running. Stop it there first, so it does not write to the database while the update changes it: docker compose stop worker-files"
    if [ "$DRY_RUN" = "1" ] || [ "$ASSUME_YES" = "1" ] || [ -z "$TTY" ]; then return 0; fi
    printf 'Press Enter once it is stopped to check again, or type "go on" to update anyway: ' >"$TTY"
    IFS= read -r answer <"$TTY" || answer="go on"
    [ "$answer" != "go on" ] || return 0
  done
}

# image_repo REF: the repository part of an image reference, without Docker
# Hub's implicit prefixes, as "docker image ls" names it. Nothing for a
# digest reference or one without a tag.
image_repo() {
  local ref="$1" repo
  case "$ref" in *@*) return 0 ;; esac
  repo="${ref%:*}"
  case "${ref##*:}" in */*) return 0 ;; esac
  [ "$repo" != "$ref" ] || return 0
  repo="${repo#docker.io/library/}"
  repo="${repo#docker.io/}"
  printf '%s' "$repo"
}

# in_lines WORD... -- TEXT: true when a line of TEXT is exactly one of the
# WORDs. Plain bash: no pipe to break, no temp file to write on a full disk.
in_lines() {
  local text word
  text="$(printf '\n%s\n' "${*: -1}")"
  for word in "${@:1:$#-2}"; do
    case "$text" in *$'\n'"$word"$'\n'*) return 0 ;; esac
  done
  return 1
}

# remove_old_images FROM TARGET: after a successful update, removes the
# tagave images older than FROM (TARGET and FROM stay, for a roll back). Only
# <registry>/tagave-app, -worker and -updater are looked at, matched exactly,
# and only plain release tags (X.Y.Z) older than FROM go; pre-releases,
# latest, edge and untagged images stay. Of the player only the exact image
# it ran before (PLAYER_IMAGE_BEFORE) goes, when the update moved it to
# another one: other tags of its repository may not be tagave's. An image any
# container uses, running or stopped, stays, and "docker image rm" runs
# without -f, so Docker refuses one in use. Volumes and the build cache are
# not touched. Call it as "remove_old_images ... || warn ...": a problem here
# never ends the update, which is done by now.
remove_old_images() {
  local from="$1" target="$2" registry floor list used ids repo tag id ref size out
  local player_repo="" player_tag="" removed="" count=0 bytes=0
  is_release "$target" || return 0
  registry="${TAGAVE_REGISTRY%/}"
  if ! list="$(docker image ls --no-trunc --format '{{.Repository}} {{.Tag}} {{.ID}}' </dev/null 2>/dev/null)"; then
    warn "Could not list the images to remove old ones; the update itself is done."
    return 0
  fi
  floor="$from"
  if ! is_release "$floor"; then
    # .env said latest: the newest local release older than TARGET stands in.
    floor=""
    while read -r repo tag id; do
      if [ "$repo" = "$registry/tagave-app" ] && is_release "$tag" && version_lt "$tag" "$target"; then
        if [ -z "$floor" ] || version_lt "$floor" "$tag"; then floor="$tag"; fi
      fi
    done < <(printf '%s\n' "$list")
    if [ -z "$floor" ]; then floor="$target"; fi
  fi
  if [ -n "${PLAYER_IMAGE_BEFORE:-}" ] && [ -n "${PLAYER_IMAGE_AFTER:-}" ]; then
    player_repo="$(image_repo "$PLAYER_IMAGE_BEFORE")"
    player_tag="${PLAYER_IMAGE_BEFORE##*:}"
    if [ -z "$player_repo" ] || [ "$player_repo:$player_tag" = "$(image_repo "$PLAYER_IMAGE_AFTER"):${PLAYER_IMAGE_AFTER##*:}" ]; then
      player_repo=""
    fi
  fi

  # Every container, stopped ones too: its image by name and by id.
  if ! ids="$(docker ps -a -q --no-trunc </dev/null 2>/dev/null)"; then
    warn "Could not list the containers, so no old image was removed; the update itself is done."
    return 0
  fi
  used="$(docker ps -a --no-trunc --format '{{.Image}}' </dev/null 2>/dev/null || true)"
  if [ -n "$ids" ]; then
    # shellcheck disable=SC2086 # one container id per word
    used="$used
$(docker inspect --format '{{.Image}}' $ids </dev/null 2>/dev/null || true)"
  fi

  while read -r repo tag id; do
    [ -n "$repo" ] || continue
    repo="${repo#docker.io/library/}"
    repo="${repo#docker.io/}"
    case "$repo" in
      "$registry/tagave-app"|"$registry/tagave-worker"|"$registry/tagave-updater")
        is_release "$tag" || continue
        version_lt "$tag" "$floor" || continue ;;
      *)
        if [ -z "$player_repo" ] || [ "$repo" != "$player_repo" ] || [ "$tag" != "$player_tag" ]; then continue; fi ;;
    esac
    ref="$repo:$tag"
    if in_lines "$ref" "$id" -- "$used"; then
      say "  Kept $ref: a container uses it."
      continue
    fi
    size="$(docker image inspect --format '{{.Size}}' "$ref" </dev/null 2>/dev/null || true)"
    if out="$(docker image rm "$ref" </dev/null 2>&1 >/dev/null)"; then
      removed="$removed $ref"
      count=$((count + 1))
      case "$size" in ''|*[!0-9]*) ;; *) bytes=$((bytes + size)) ;; esac
    else
      warn "Could not remove $ref: ${out##*$'\n'}"
    fi
  done < <(printf '%s\n' "$list")
  if [ "$count" -eq 0 ]; then
    say "  No old images to remove (keeping $target and $floor)."
  else
    ok "Removed $count old image(s), $(awk -v b="$bytes" 'BEGIN { printf "%.1f GB", b / 1073741824 }' </dev/null || true) by Docker's count:$removed"
  fi
}

run_update() {
  say "${C_BOLD}tagave update${C_OFF}"
  case "$INSTALL_DIR" in /*) ;; *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;; esac
  load_install
  # Now, not only once the question is answered (lock_update).
  if [ "$DRY_RUN" != "1" ]; then
    [ "$ROLE" = "files" ] || refuse_closed_updater
    refuse_held_lock
    refuse_cut_off_tunnel
  fi
  check_docker
  MANIFEST_ERR_FILE="$(mktemp "${TMPDIR:-/tmp}/tagave-manifest.XXXXXX")"
  trap cleanup_temps EXIT

  if [ "$ROLE" = "files" ]; then
    update_files_computer
  else
    update_app_computer
  fi
}

update_app_computer() {
  local workers worker
  step "Checking versions"
  probe_app
  say "  This install:     ${CURRENT:-unknown} (TAGAVE_VERSION in .env)"
  say "  Running now:      $P_VERSION"
  TARGET="$(normalize_version "$VERSION")"
  if [ -z "$TARGET" ]; then
    TARGET="$(latest_release)"
    [ -n "$TARGET" ] || die "could not look up the newest release on GitHub. Pass the version yourself: install-tagave.sh update --version X.Y.Z (see https://github.com/$TAGAVE_REPO/releases)."
  fi
  check_tag "$TARGET"
  say "  Target:           $TARGET"
  settle_from_version

  if [ "$TARGET" = "$FROM_VERSION" ] && { ! is_release "$TARGET" || [ "$P_VERSION" = "$TARGET" ]; }; then
    pin_in_place
    return 0
  fi
  if is_release "$TARGET" && is_release "$FROM_VERSION" && version_lt "$TARGET" "$FROM_VERSION"; then
    die "$TARGET is older than $FROM_VERSION, which runs here. tagave's database changes only go forward, so going back means restoring the backup taken before the update: see docs/operations.md, section Roll back."
  fi
  check_target_images
  # A manifest that does not check out stops the update here, before the backup.
  check_release "$TARGET" || true

  workers="$(local_workers)"
  step "Update ${FROM_VERSION:-unknown} -> $TARGET"
  if is_release "$TARGET"; then say "  Release notes: $(release_notes_url "$TARGET")"; fi
  if [ "$ROLE" = "app" ]; then
    say "  0. first, on the music computer: docker compose stop worker-files"
    say "     (an old file worker must not write to the database while it changes)"
  fi
  say "  1. back up the database and this configuration to $INSTALL_DIR/backups/"
  say "  2. set TAGAVE_VERSION=$TARGET in .env"
  say "  3. download the $TARGET images"
  say "  4. stop the workers, start the new app (it updates the database) and wait until it is healthy"
  say "  5. start the workers and wait until they run the same build"
  if [ "$ROLE" = "all" ] && has_service player; then
    say "     and the player; when the new release pins another Navidrome version, the"
    say "     player is stopped and its data copied before the new app starts"
  fi
  if [ "$ROLE" = "app" ]; then
    say "  Afterwards, run install-tagave.sh update on the music computer too."
  fi
  [ "$ROLE" != "app" ] || check_remote_file_worker
  if [ "$DRY_RUN" = "1" ]; then
    say ""
    say "  Dry run: nothing changed."
    return 0
  fi
  confirm "Update to $TARGET now?"
  lock_update

  step "Backing up"
  save_configuration
  backup_database
  prune_update_dumps
  ON_DIE=print_rollback

  step "Switching to $TARGET"
  PLAYER_IMAGE_BEFORE="$(player_image)"
  VERSION="$TARGET"
  fetch_compose_files
  migrate_install_env
  set_env_version "$INSTALL_DIR/.env" "$TARGET"
  set_env_version "$INSTALL_DIR/$WORKER_ENV_NAME" "$TARGET"
  ok "TAGAVE_VERSION=$TARGET"
  apply_release_pins "$TARGET"
  validate_compose
  PLAYER_IMAGE_AFTER="$(player_image)"
  compose pull || die "downloading the $TARGET images failed (see above)."

  step "Restarting"
  if [ -n "$workers" ]; then
    # shellcheck disable=SC2086 # one service name per word
    compose stop $workers || die "could not stop the workers (see above)."
  fi
  if [ -n "$PLAYER_IMAGE_BEFORE" ] && [ -n "$PLAYER_IMAGE_AFTER" ] && [ "$PLAYER_IMAGE_BEFORE" != "$PLAYER_IMAGE_AFTER" ]; then
    snapshot_player
  fi
  NEW_APP_STARTED=1
  compose up -d app || die "the new app did not start (see above)."
  say "  Waiting for the web app (it applies any database changes first)..."
  if wait_for app healthy 600; then
    ok "Web app is up"
  else
    compose logs --tail 40 app >&2 || true
    die "the web app did not become healthy on $TARGET. The log above says why."
  fi
  compose up -d || die "docker compose could not start the workers (see above)."
  for worker in $workers; do
    wait_for_worker "$worker"
  done
  wait_for_update_health || die "tagave $TARGET did not report healthy in time. Check: docker compose logs --tail 50"
  ok "tagave $TARGET is healthy"
  ON_DIE=""
  # A player that does not come back is reported, not rolled back: tagave
  # itself runs fine without it.
  [ -z "$PLAYER_IMAGE_AFTER" ] || wait_for_player || true
  # The layout move runs in its own container, which takes the lock itself. Nothing here writes .env from now on.
  tunnel_unlock
  # An app computer has no music folder to move.
  [ "$ROLE" = "app" ] || move_music_layout

  step "Old images"
  remove_old_images "$FROM_VERSION" "$TARGET" || warn "Removing old images did not finish; the update itself is done."

  step "Done"
  say "  tagave now runs $TARGET. The backup from before the update is in $UPDATE_BACKUP_DIR."
  if [ "$ROLE" = "app" ]; then
    say "  Now run install-tagave.sh update on the music computer, so the file worker runs $TARGET too."
  fi
  print_rollback
}

update_files_computer() {
  local app_version builds i
  step "Checking versions"
  app_version="$(remote_app_version)"
  say "  This computer:    ${CURRENT:-unknown} (TAGAVE_VERSION in .env)"
  if [ -n "$app_version" ]; then
    say "  App computer:     $app_version ($APP_URL)"
  else
    say "  App computer:     not reachable at ${APP_URL:-an unknown address}"
  fi
  TARGET="$(normalize_version "$VERSION")"
  if [ -z "$app_version" ]; then
    [ -n "$TARGET" ] || die "could not ask the app computer for its version. Pass --app-url with the address you open tagave at (for example http://192.168.1.10:3100), or --version with the version it runs."
    warn "Could not check the app computer's version; using --version $TARGET as given."
  else
    TARGET="${TARGET:-$app_version}"
    if [ "$TARGET" != "$app_version" ]; then
      die "the app computer runs $app_version, and the file worker must run the same version. Update the app computer first (install-tagave.sh update there), then run this again without --version."
    fi
  fi
  check_tag "$TARGET"
  say "  Target:           $TARGET"
  settle_from_version
  if [ "$TARGET" = "$FROM_VERSION" ]; then
    pin_in_place
    return 0
  fi
  check_target_images

  step "Update ${FROM_VERSION:-unknown} -> $TARGET"
  say "  1. save this configuration to $INSTALL_DIR/backups/ (the database lives on the app computer)"
  say "  2. set TAGAVE_VERSION=$TARGET in .env"
  say "  3. download the $TARGET worker image and restart the file worker"
  if [ "$DRY_RUN" = "1" ]; then
    say ""
    say "  Dry run: nothing changed."
    return 0
  fi
  confirm "Update the file worker to $TARGET now?"

  save_configuration
  ON_DIE=print_rollback
  VERSION="$TARGET"
  fetch_compose_files
  migrate_install_env
  set_env_version "$INSTALL_DIR/.env" "$TARGET"
  ok "TAGAVE_VERSION=$TARGET"
  apply_release_pins "$TARGET"
  validate_compose
  compose pull || die "downloading the $TARGET worker image failed (see above)."
  compose up -d || die "docker compose could not start the file worker (see above)."
  wait_for_worker worker-files
  if [ -n "$app_version" ]; then
    i=0
    say "  Waiting for the app computer to see the same build on every worker..."
    while :; do
      builds="$(remote_builds_status)"
      [ "$builds" != "pass" ] || break
      if [ "$i" -ge "${TAGAVE_HEALTH_TIMEOUT:-180}" ]; then
        warn "The app computer still reports workers on another build. Check Settings > Updates in the app."
        break
      fi
      sleep 3
      i=$((i + 3))
    done
    [ "$builds" != "pass" ] || ok "The app and every worker run the same build"
  fi
  ON_DIE=""
  move_music_layout
  step "Old images"
  remove_old_images "$FROM_VERSION" "$TARGET" || warn "Removing old images did not finish; the update itself is done."
  step "Done"
  say "  The file worker now runs $TARGET."
  print_rollback
}

run_status() {
  local latest app_version builds have
  case "$INSTALL_DIR" in /*) ;; *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;; esac
  load_install
  check_docker
  say "${C_BOLD}tagave in $INSTALL_DIR${C_OFF}"
  say "  Role:             $ROLE"
  say "  Version (.env):   ${CURRENT:-unknown}"

  if [ "$ROLE" = "files" ]; then
    app_version="$(remote_app_version)"
    if [ -n "$app_version" ]; then
      say "  App computer:     $app_version ($APP_URL)"
      builds="$(remote_builds_status)"
      say "  Worker builds:    ${builds:-unknown} (pass means the app and every worker match)"
      if is_release "$app_version" && [ "$app_version" != "$CURRENT" ]; then
        warn "The app computer runs $app_version but this file worker is set to $CURRENT. Run: install-tagave.sh update"
      fi
    else
      say "  App computer:     not reachable at ${APP_URL:-an unknown address} (pass --app-url)"
    fi
  else
    probe_app
    say "  Running now:      $P_VERSION"
    say "  Health:           $P_STATUS (database $P_DB, migrations $P_MIG)"
    say "  Worker builds:    $P_BUILDS (pass means the app and every worker match)"
  fi
  # A floating .env (latest) is judged by the version that runs.
  have="$CURRENT"
  if ! is_release "$have" && [ "$ROLE" != "files" ] && is_release "$P_VERSION"; then have="$P_VERSION"; fi
  if ! is_release "$CURRENT" && [ -n "$CURRENT" ]; then
    warn ".env says TAGAVE_VERSION=$CURRENT, which moves with every pull. Pin it with: install-tagave.sh update"
  fi

  if [ "$ROLE" = "all" ] && has_service player; then
    say "  Player:           $(container_health player) (port $(env_get TAGAVE_PLAYER_PORT "$INSTALL_DIR/.env"))"
  elif [ "$ROLE" = "all" ]; then
    say "  Player:           off (./install-tagave.sh enable-player adds it)"
  fi
  [ "$ROLE" = "files" ] || show_setup_code

  step "Containers"
  compose ps --format 'table {{.Service}}\t{{.State}}\t{{.Status}}' || true

  step "Releases"
  latest="$(latest_release)"
  if [ -z "$latest" ]; then
    say "  Could not look up the newest release (https://github.com/$TAGAVE_REPO/releases)."
  elif is_release "$have" && version_lt "$have" "$latest"; then
    say "  tagave $latest is out: $(release_notes_url "$latest")"
    if [ "$ROLE" = "files" ]; then
      say "  Update the app computer first, then run here: install-tagave.sh update"
    else
      say "  To update: install-tagave.sh update"
    fi
  elif [ "$have" = "$latest" ]; then
    ok "Up to date ($latest is the newest release)"
  else
    say "  Newest release: $latest (this install runs ${have:-an unknown version})"
  fi
}

# pending_setup_code: the setup code, while tagave waits for its first
# account (tagave-doctor setup-code in the app container). Nothing when no
# setup is pending, or when the app does not answer.
pending_setup_code() {
  local code
  code="$(compose exec -T app node packages/doctor/dist/cli.js setup-code 2>/dev/null | tail -n 1 || true)"
  if printf '%s' "$code" | grep -Eqx '[A-Za-z0-9]{4}-[A-Za-z0-9]+'; then printf '%s' "$code"; fi
}

# show_setup_code: the setup code line of status. Only status, the app's log
# and tagave-doctor setup-code show the code itself.
show_setup_code() {
  local code
  code="$(pending_setup_code)"
  [ -z "$code" ] || say "  Setup code:       $code (asked for when the first account is made)"
}

# file_owner FILE: "uid:gid" of FILE (GNU stat, then BSD stat).
file_owner() { stat -c '%u:%g' "$1" 2>/dev/null || stat -f '%u:%g' "$1" 2>/dev/null; }

# docker_rootless: Docker runs rootless (its security options name rootless,
# as the music layout check reads them; TAGAVE_TEST_DOCKER_SECURITY stands in
# for them in tests). There the user who runs Docker is uid 0 in a container.
docker_rootless() {
  local security="${TAGAVE_TEST_DOCKER_SECURITY:-}"
  [ -n "$security" ] \
    || security="$(run_limited "$DOCKER_WAIT" docker info --format '{{range .SecurityOptions}}{{.}} {{end}}' 2>/dev/null)" \
    || security=""
  case " $security " in *name=rootless*) return 0 ;; esac
  return 1
}

# tunnel_probe URL: asks URL from inside the app container (the image has node,
# not curl) and succeeds when it answers 2xx within 5 seconds.
tunnel_probe() {
  compose exec -T app node -e '
    fetch(process.argv[1], { signal: AbortSignal.timeout(5000) })
      .then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));
  ' "$1" >/dev/null 2>&1
}

# tunnel_connected: cloudflared reports a connection to Cloudflare on its
# metrics port (/ready answers 200 once at least one connection is up),
# asked every 2 seconds for up to TUNNEL_WAIT seconds.
tunnel_connected() {
  local i=0
  while [ "$i" -lt "$TUNNEL_WAIT" ]; do
    tunnel_probe "$TUNNEL_URL/ready" && return 0
    case "$(container_health tunnel)" in exited|dead|missing) return 1 ;; esac
    sleep 2
    i=$((i + 2))
  done
  return 1
}

# tunnel_containers: ids of this install's cloudflared containers, found by
# compose's labels, so one an older compose file left behind counts too, and a
# check connector the updater left (packages/updater/src/tunnelBase.ts).
tunnel_containers() {
  local project
  project="$(env_get COMPOSE_PROJECT_NAME "$INSTALL_DIR/.env")"
  docker ps -a -q --filter "label=com.docker.compose.project=${project:-$PROJECT_NAME}" \
    --filter "label=com.docker.compose.service=tunnel" \
    && docker ps -a -q --filter "label=tagave.updater.tunnel-check=${project:-$PROJECT_NAME}"
}

# remove_tunnel_container: stops and removes cloudflared. No container is
# fine; a configuration docker compose cannot read, a docker error, or a
# container still there afterwards stops the installer before .env or the
# token change, so a connector that may still serve the public address is
# never reported removed.
remove_tunnel_container() {
  local services ids
  services="$(compose --profile tunnel config --services)" \
    || die "docker compose cannot read this install's configuration (see above). Nothing changed; fix that and run this again."
  if printf '%s\n' "$services" | grep -qx tunnel; then
    compose --profile tunnel rm --stop --force tunnel \
      || die "docker compose could not stop and remove cloudflared (see above). Nothing changed; fix that and run this again."
  fi
  ids="$(tunnel_containers)" || die "could not check that cloudflared is gone (see above). Nothing changed; run this again."
  if [ -n "$ids" ]; then
    # one the compose files no longer declare
    # shellcheck disable=SC2086 # container ids, one word each
    docker rm --force $ids >/dev/null \
      || die "docker could not remove cloudflared (see above). Nothing changed; fix that and run this again."
    ids="$(tunnel_containers)" || die "could not check that cloudflared is gone (see above). Nothing changed; run this again."
  fi
  [ -z "$ids" ] \
    || die "cloudflared is still there after removing it. Nothing changed; remove it with: docker rm --force $(printf '%s' "$ids" | tr '\n' ' ')and run this again."
}

# ---------------------------------------------------------------------------
# enable-updater and disable-updater
# ---------------------------------------------------------------------------

# Adds the opt-in updater to an existing install: profile "updater", the
# install folder (mounted at the same path inside it) and the URL the app
# reaches it at. Then starts it and restarts the app, which joins the
# updater's internal network and picks up TAGAVE_UPDATER_URL.
run_enable_updater() {
  local env_file profiles
  say "${C_BOLD}tagave: add the in-app updater${C_OFF}"
  case "$INSTALL_DIR" in /*) ;; *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;; esac
  load_install
  migrate_install_env
  [ "$ROLE" != "files" ] || die "this computer runs only the file worker; add the updater on the app computer"
  check_value "install directory" "$INSTALL_DIR"
  case "$INSTALL_DIR" in *'|'*|*'&'*) die "the install directory cannot contain | or &" ;; esac
  env_file="$INSTALL_DIR/.env"
  check_docker
  if [ "${TAGAVE_SKIP_IMAGE_CHECK:-0}" != "1" ]; then
    MANIFEST_ERR_FILE="$(mktemp "${TMPDIR:-/tmp}/tagave-manifest.XXXXXX")"
    trap 'rm -f "$MANIFEST_ERR_FILE"' EXIT
    image_exists "$TAGAVE_REGISTRY/tagave-updater:$CURRENT" \
      || die "release $CURRENT has no in-app updater image ($TAGAVE_REGISTRY/tagave-updater:$CURRENT). Move to a newer release first (./install-tagave.sh update), then run this again."
  fi

  say ""
  say "  The updater lets Settings > Updates install a new release: it backs up the"
  say "  database, sets TAGAVE_VERSION, pulls, restarts, checks health and rolls back"
  say "  on failure. To do that it mounts the Docker socket, which gives it the power"
  say "  of root on this computer, and this folder ($INSTALL_DIR)."
  say "  It publishes no port; only the app can reach it, with signed requests."
  say "  docs/security.md explains it. Remove it any time: ./install-tagave.sh disable-updater"
  confirm "Add the in-app updater?"

  step "Configuring"
  profiles="$(env_get COMPOSE_PROFILES "$env_file")"
  if ! has_updater_profile "$env_file"; then
    set_env_key "$env_file" COMPOSE_PROFILES "${profiles:+$profiles,}updater"
  fi
  set_env_key "$env_file" TAGAVE_INSTALL_DIR "$INSTALL_DIR"
  set_env_key "$env_file" TAGAVE_UPDATER_URL "$UPDATER_URL"
  ok "COMPOSE_PROFILES=$(env_get COMPOSE_PROFILES "$env_file"), TAGAVE_INSTALL_DIR, TAGAVE_UPDATER_URL in .env"
  has_service updater \
    || die "the compose files in $INSTALL_DIR have no updater service (they come from an older release). Run ./install-tagave.sh update to a release with the updater first; .env already has the settings."
  validate_compose

  if [ "$NO_START" = "1" ]; then
    step "Configuration written; nothing started (--no-start)"
    say "  Start it with:  cd $INSTALL_DIR && docker compose up -d"
    return 0
  fi
  step "Starting the updater and restarting the app"
  compose pull updater || die "downloading the updater image failed (see above)."
  compose up -d updater app || die "docker compose could not start the updater (see above)."
  if wait_for app healthy 600; then
    ok "Web app is up; Settings > Updates now offers the update button"
  else
    compose logs --tail 40 app >&2 || true
    die "the web app did not become healthy after the restart. The log above says why."
  fi
}

# Removes the updater container and its settings; the app restarts without it.
run_disable_updater() {
  local env_file profiles
  say "${C_BOLD}tagave: remove the in-app updater${C_OFF}"
  case "$INSTALL_DIR" in /*) ;; *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;; esac
  load_install
  migrate_install_env
  env_file="$INSTALL_DIR/.env"
  check_docker
  if [ "$NO_START" != "1" ]; then
    compose rm --stop --force updater >/dev/null 2>&1 || true
  fi
  profiles="$(env_get COMPOSE_PROFILES "$env_file" | tr ',' '\n' | grep -vx updater | paste -sd, - || true)"
  set_env_key "$env_file" COMPOSE_PROFILES "$profiles"
  set_env_key "$env_file" TAGAVE_UPDATER_URL ""
  ok "COMPOSE_PROFILES=$profiles; TAGAVE_UPDATER_URL cleared"
  validate_compose
  if [ "$NO_START" = "1" ]; then return 0; fi
  if [ "$ROLE" != "files" ]; then
    compose up -d app || die "docker compose could not restart the app (see above)."
  fi
  ok "The updater is removed; Settings > Updates shows the update command again"
}

# ---------------------------------------------------------------------------
# enable-player and disable-player
# ---------------------------------------------------------------------------

# Adds the opt-in player to an existing install: profile "player", its admin
# password and encryption key (generated once, kept in .env only), the URL
# the app reaches it at and the port phone apps use. Then starts it and
# restarts the app, which picks up TAGAVE_PLAYER_URL.
run_enable_player() {
  local env_file profiles public
  say "${C_BOLD}tagave: add the player${C_OFF}"
  case "$INSTALL_DIR" in /*) ;; *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;; esac
  load_install
  migrate_install_env
  [ "$ROLE" = "all" ] || die "$PLAYER_SPLIT_REASON"
  env_file="$INSTALL_DIR/.env"
  [ -n "$PLAYER_PORT" ] || PLAYER_PORT="$(env_get TAGAVE_PLAYER_PORT "$env_file")"
  PLAYER_PORT="${PLAYER_PORT:-4533}"
  is_port "$PLAYER_PORT" || die "player port must be a number from 1 to 65535, not '$PLAYER_PORT'"
  [ "$PLAYER_PORT" != "$PORT" ] || die "the player and the web app cannot share port $PORT; pick another with --player-port"
  check_docker

  say ""
  say "  The player is Navidrome, an open-source music server, run next to tagave. It"
  say "  plays your albums inside tagave and lets phone apps stream your library."
  say "  - It reads your music folder read-only, and keeps its own database in a new"
  say "    Docker volume (player-data)."
  if [ "$(env_get TAGAVE_PLAYER_BIND "$env_file")" = "127.0.0.1" ]; then
    say "  - It publishes port $PLAYER_PORT on this computer only (TAGAVE_PLAYER_BIND, set by"
    say "    enable-tunnel); phone apps use tagave's public address."
  else
    say "  - It publishes port $PLAYER_PORT on this computer's network, for phone apps."
    say "    Keep that port inside your home network or VPN; never forward it from your router."
  fi
  say "  - Its admin password is generated now and kept only in .env (TAGAVE_PLAYER_PASSWORD)."
  say "  Remove it any time: ./install-tagave.sh disable-player"
  confirm "Add the player?"

  step "Configuring"
  WITH_PLAYER=1
  settle_player_secrets
  profiles="$(env_get COMPOSE_PROFILES "$env_file")"
  if ! has_player_profile "$env_file"; then
    set_env_key "$env_file" COMPOSE_PROFILES "${profiles:+$profiles,}player"
  fi
  set_env_key "$env_file" TAGAVE_PLAYER_URL "$PLAYER_URL"
  set_env_key "$env_file" TAGAVE_PLAYER_USER "$PLAYER_USER"
  set_env_key "$env_file" TAGAVE_PLAYER_PORT "$PLAYER_PORT"
  set_env_key "$env_file" TAGAVE_PLAYER_PASSWORD "$PLAYER_PASSWORD"
  set_env_key "$env_file" TAGAVE_PLAYER_ENCRYPTION_KEY "$PLAYER_ENCRYPTION_KEY"
  ok "COMPOSE_PROFILES=$(env_get COMPOSE_PROFILES "$env_file"), TAGAVE_PLAYER_URL, TAGAVE_PLAYER_USER, TAGAVE_PLAYER_PORT=$PLAYER_PORT and the player's secrets in .env"
  has_service player \
    || die "the compose files in $INSTALL_DIR have no player service (they come from an older release). Run ./install-tagave.sh update to a release with the player first; .env already has the settings."
  validate_compose

  if [ "$NO_START" = "1" ]; then
    step "Configuration written; nothing started (--no-start)"
    say "  Start it with:  cd $INSTALL_DIR && docker compose up -d"
    return 0
  fi
  step "Starting the player and restarting the app"
  compose pull player || die "downloading the player image failed (see above)."
  compose up -d player app || die "docker compose could not start the player (see above)."
  if wait_for app healthy 600; then
    ok "Web app is up"
  else
    compose logs --tail 40 app >&2 || true
    die "the web app did not become healthy after the restart. The log above says why."
  fi
  wait_for_player || die "the player did not start. The log above says why; fix it and run this again, or remove it with ./install-tagave.sh disable-player."
  say ""
  public="$(public_url_of "$env_file")"
  if [ -n "$public" ]; then
    say_phone_access "$public"
  else
    say "  Phone apps connect to http://$(detect_address):$PLAYER_PORT with the user admin and"
    say "  the password TAGAVE_PLAYER_PASSWORD in .env, or a user you create in Navidrome's"
    say "  web page at that address."
  fi
  say "  The first scan of a large library can take hours."
}

# Removes the player container and turns the profile off. The admin password
# and the encryption key stay in .env, and its data (the volume and its rows
# in tagave's database) stays unless the owner says yes, so turning the player
# on again finds the same Navidrome. The listens it recorded stay either way
# unless the owner also asks for those to go.
run_disable_player() {
  local env_file profiles project volume answer=""
  say "${C_BOLD}tagave: remove the player${C_OFF}"
  case "$INSTALL_DIR" in /*) ;; *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;; esac
  load_install
  migrate_install_env
  env_file="$INSTALL_DIR/.env"
  check_docker
  if [ "$NO_START" != "1" ]; then
    compose rm --stop --force player >/dev/null 2>&1 || true
  fi
  profiles="$(env_get COMPOSE_PROFILES "$env_file" | tr ',' '\n' | grep -vx player | paste -sd, - || true)"
  set_env_key "$env_file" COMPOSE_PROFILES "$profiles"
  set_env_key "$env_file" TAGAVE_PLAYER_URL ""
  ok "COMPOSE_PROFILES=$profiles; TAGAVE_PLAYER_URL cleared (the player's password and key stay in .env)"
  validate_compose
  if [ "$NO_START" = "1" ]; then
    ok "The player is off in .env; nothing was stopped (--no-start)"
  else
    compose up -d app || die "docker compose could not restart the app (see above)."
    ok "The player is removed"
  fi

  project="$(env_get COMPOSE_PROJECT_NAME "$env_file")"
  volume="${project:-$PROJECT_NAME}_player-data"
  [ "$NO_START" != "1" ] || return 0
  if [ "$DELETE_DATA" != "1" ] && [ -n "$TTY" ]; then
    say "  The player's data: Navidrome's database (its own plays, stars and users) and, in tagave,"
    say "  the player's library, play counts and connected Last.fm and ListenBrainz accounts. A server of"
    say "  your own in Settings > Playback keeps its data and the accounts."
    printf '%s' "Also delete the player's data? Your listens stay. This cannot be undone. (y/N): " >"$TTY"
    IFS= read -r answer <"$TTY" || answer=""
    case "$answer" in y|Y|yes|Yes|YES) DELETE_DATA=1 ;; esac
  fi
  if [ "$DELETE_DATA" != "1" ]; then
    say "  The player's data is kept (the Docker volume $volume and its rows in tagave), so"
    say "  enable-player picks it up again. To delete it later: docker volume rm $volume, and"
    say "    docker compose exec app node packages/doctor/dist/cli.js purge-module player [--delete-history]"
    return 0
  fi
  if [ "$DELETE_HISTORY" != "1" ] && [ -n "$TTY" ]; then
    printf '%s' "Also delete the listens the player recorded? Listens you added yourself stay. (y/N): " >"$TTY"
    IFS= read -r answer <"$TTY" || answer=""
    case "$answer" in y|Y|yes|Yes|YES) DELETE_HISTORY=1 ;; esac
  fi
  purge_module_rows player
  if docker volume inspect "$volume" >/dev/null 2>&1; then
    docker volume rm "$volume" >/dev/null || die "could not delete the volume $volume (see above)."
    ok "Deleted the volume $volume"
  fi
}

# The rows a module keeps in tagave's database, deleted by the doctor in the
# app container (packages/doctor/src/modulePurge.ts; the same one the
# updater runs for disable-module). The doctor answers one JSON line.
purge_module_rows() {
  local id="$1" out
  wait_for app healthy 300 || die "the app is not running, so the $id's rows in tagave were not deleted; start it, then: docker compose exec app node packages/doctor/dist/cli.js purge-module $id"
  if [ "$DELETE_HISTORY" = "1" ]; then
    out="$(compose exec -T app node packages/doctor/dist/cli.js purge-module "$id" --json --delete-history 2>&1 || true)"
  else
    out="$(compose exec -T app node packages/doctor/dist/cli.js purge-module "$id" --json 2>&1 || true)"
  fi
  case "$out" in
    *'{"purged":'*)
      if [ "$DELETE_HISTORY" = "1" ]; then ok "Deleted the $id's rows in tagave's database and the listens it recorded"
      else ok "Deleted the $id's rows in tagave's database; your listens stay"; fi ;;
    *) printf '%s\n' "$out" | tail -n 3 >&2
       die "deleting the $id's rows in tagave's database failed (above); nothing else was deleted. Once the app runs: docker compose exec app node packages/doctor/dist/cli.js purge-module $id" ;;
  esac
}

# ---------------------------------------------------------------------------
# enable-tunnel and disable-tunnel
# ---------------------------------------------------------------------------

# has_tunnel_profile FILE: COMPOSE_PROFILES in FILE includes "tunnel".
has_tunnel_profile() {
  case ",$(env_get COMPOSE_PROFILES "$1")," in *,tunnel,*) return 0 ;; esac
  return 1
}

# public_url_of FILE: PUBLIC_URL in FILE when phones reach tagave there (the
# tunnel is on, or it is https on a public name or address, as the app's
# isPublicHost decides); nothing otherwise.
public_url_of() {
  local url host
  url="$(env_get PUBLIC_URL "$1")"
  if has_tunnel_profile "$1"; then printf '%s' "$url"; return 0; fi
  case "$url" in https://*) ;; *) return 0 ;; esac
  host="$(printf '%s' "${url#https://}" | cut -d/ -f1 | tr '[:upper:]' '[:lower:]')"
  case "$host" in \[*) return 0 ;; esac
  host="${host%:*}"
  host="${host%.}"
  case "$host" in
    localhost|*.local|*.lan|*.home.arpa|*.internal|*.ts.net|*.localhost|*[!a-z0-9.-]*) return 0 ;;
    *[!0-9.]*) ;;
    0.*|10.*|127.*|169.254.*|192.168.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*|100.6[4-9].*|100.[7-9][0-9].*|100.1[01][0-9].*|100.12[0-7].*) return 0 ;;
  esac
  case "$host" in *.*) printf '%s' "$url" ;; esac
}

# say_phone_access PUBLIC: how phone apps sign in at tagave's public address.
say_phone_access() {
  say "  Phone apps connect to $1 with each person's own user name and phone"
  say "  password, set in Your settings > Listening (which shows the user name too)."
}

# read_tunnel_token: TUNNEL_TOKEN from --tunnel-token-file, else from the
# terminal without echo. Only shell builtins touch the value, so it is never
# in a process's arguments, and no message repeats it. A pasted dashboard
# command ("cloudflared service install <token>") gives its last word.
read_tunnel_token() {
  local raw=""
  if [ -n "$TUNNEL_TOKEN_FILE" ]; then
    [ -f "$TUNNEL_TOKEN_FILE" ] && [ -r "$TUNNEL_TOKEN_FILE" ] \
      || die "cannot read the tunnel token file $TUNNEL_TOKEN_FILE"
    IFS= read -r raw <"$TUNNEL_TOKEN_FILE" || true
  elif [ -n "$TTY" ]; then
    say "  The tunnel token is in the install command Cloudflare shows for the tunnel"
    say "  (Networking > Tunnels > your tunnel): the long string at its end. It is not shown as you type."
    printf '%s' "Tunnel token: " >"$TTY"
    IFS= read -rs raw <"$TTY" || raw=""
    printf '\n' >"$TTY"
  else
    die "no tunnel token: pass --tunnel-token-file FILE (a file readable only by you), or run this in a terminal to type it."
  fi
  raw="${raw//$'\r'/}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  TUNNEL_TOKEN="${raw##*[[:space:]]}"
  [[ "$TUNNEL_TOKEN" =~ ^[A-Za-z0-9+/=_-]{20,}$ ]] \
    || die "that does not look like a tunnel token (one long line of letters, digits and +/=_-). Copy it again from the Cloudflare dashboard."
}

# write_tunnel_token FILE: TUNNEL_TOKEN into FILE, mode 600, in a folder only
# this user can open. (run_enable_tunnel settles who owns it.)
write_tunnel_token() {
  local file="$1" tmp
  ( umask 077; mkdir -p "$(dirname "$file")" )
  chmod 700 "$(dirname "$file")"
  tmp="$(dirname "$file")/.tunnel-token.tmp.$$"
  ( umask 077; printf '%s\n' "$TUNNEL_TOKEN" >"$tmp" )
  chmod 600 "$tmp"
  mv -f "$tmp" "$file"
}

# Serves tagave through a Cloudflare Tunnel: profile "tunnel", the token in
# secrets/tunnel-token, the public https address as PUBLIC_URL (the old
# https one stays in ALLOWED_ORIGINS), and the player's port on this
# computer only unless --keep-player-port. Then starts cloudflared and
# restarts the app (and the player, for its port).
run_enable_tunnel() {
  local env_file token_file old_url origins keep_old="" drop_old="" new_origins bind="" default_url="" answer="" profiles tunnel_user="" start rootless=0
  say "${C_BOLD}tagave: serve it through a Cloudflare Tunnel${C_OFF}"
  case "$INSTALL_DIR" in /*) ;; *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;; esac
  load_install
  [ "$ROLE" != "files" ] || die "this computer runs only the file worker; run enable-tunnel on the app computer"
  tunnel_lock
  refuse_cut_off_tunnel
  drop_token_copies || true # it warned
  migrate_install_env
  env_file="$INSTALL_DIR/.env"
  token_file="$INSTALL_DIR/secrets/tunnel-token"
  check_docker

  old_url="$(env_get PUBLIC_URL "$env_file" | tr '[:upper:]' '[:lower:]')"
  old_url="${old_url%/}"
  if [ -z "$PUBLIC_URL" ] && has_tunnel_profile "$env_file"; then
    case "$old_url" in https://*) default_url="$old_url" ;; esac
  fi
  ask PUBLIC_URL "The tunnel's public address (its Published application route in Cloudflare), e.g. https://music.example.com" "$default_url"
  # Scheme and host name are case-insensitive: one spelling everywhere.
  PUBLIC_URL="$(printf '%s' "${PUBLIC_URL%/}" | tr '[:upper:]' '[:lower:]')"
  [ -n "$PUBLIC_URL" ] || die "enable-tunnel needs the tunnel's public address: --public-url https://music.example.com"
  [[ "$PUBLIC_URL" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] \
    || die "--public-url must be an https address with no path, e.g. https://music.example.com (not '$PUBLIC_URL')"

  # Before anything is asked for or written: compose files from an older
  # release have no tunnel service, and an https PUBLIC_URL without the
  # tunnel would leave tagave at an address nothing serves.
  compose --profile tunnel config --services 2>/dev/null | grep -x tunnel >/dev/null \
    || die "the compose files in $INSTALL_DIR have no tunnel service (they come from an older release). Run ./install-tagave.sh update to a release with the tunnel first, then run this again. Nothing changed."

  TUNNEL_TOKEN=""
  if [ -n "$TUNNEL_TOKEN_FILE" ] || [ ! -s "$token_file" ]; then read_tunnel_token; fi
  # cloudflared runs as the owner of the token file (TAGAVE_TUNNEL_USER). As
  # root the file goes to cloudflared's own user (65532, the image's default)
  # so the container needs no root; otherwise a new file is this user's, and a
  # kept one keeps its owner, whoever wrote it. Rootless Docker maps the user
  # who runs it to uid 0 inside the container: cloudflared runs as 0:0 there,
  # which is this user on the computer, and the file stays mode 600.
  if [ "$(id -u)" != 0 ] && docker_rootless; then rootless=1; fi
  if [ "$(id -u)" = 0 ]; then
    tunnel_user=""
  elif [ "$rootless" = 1 ]; then
    if [ -z "$TUNNEL_TOKEN" ] && [ "$(file_owner "$token_file")" != "$(id -u):$(id -g)" ]; then
      die "Docker runs rootless, and $token_file belongs to another user, so cloudflared could not read it. Run this again with --tunnel-token-file FILE to write it as you."
    fi
    tunnel_user="0:0"
  elif [ -n "$TUNNEL_TOKEN" ]; then
    tunnel_user="$(id -u):$(id -g)"
  else
    tunnel_user="$(file_owner "$token_file")" \
      || die "cannot tell who owns $token_file. Run this again as the user who first ran enable-tunnel."
  fi

  if [ -n "$old_url" ] && [ "$old_url" != "$PUBLIC_URL" ]; then
    case "$old_url" in https://*) keep_old="$old_url" ;; *) drop_old="$old_url" ;; esac
  fi
  origins="$(env_get ALLOWED_ORIGINS "$env_file")"
  new_origins="$(merge_origins "$PUBLIC_URL" "$(merge_origins "$drop_old" "$origins")" "$keep_old")"

  # The first run takes the player's port off the network; a re-run keeps
  # what .env says (the owner may have chosen to keep the port before).
  # --keep-player-port keeps a network address the owner set (one LAN
  # address, say) and otherwise publishes on every address, as before.
  if grep -q '^TAGAVE_PLAYER_BIND=' "$env_file" 2>/dev/null; then
    bind="$(env_get TAGAVE_PLAYER_BIND "$env_file")"
  else
    bind="127.0.0.1"
  fi
  if [ "$KEEP_PLAYER_PORT" = "1" ]; then
    case "$bind" in 127.0.0.1|localhost|::1|'[::1]') bind="" ;; esac
  fi
  if [ "$KEEP_PLAYER_PORT" != "1" ] && [ -n "$TTY" ] && has_player_profile "$env_file"; then
    if [ "$bind" = "127.0.0.1" ]; then
      printf '%s' "Stop publishing the player's port on your network? Phone apps then use $PUBLIC_URL. [Y/n]: " >"$TTY"
      IFS= read -r answer <"$TTY" || answer=""
      case "$answer" in n|N|no|No|NO) bind="" ;; esac
    elif [ -z "$bind" ]; then
      printf '%s' "Stop publishing the player's port on your network? Phone apps then use $PUBLIC_URL. [y/N]: " >"$TTY"
      IFS= read -r answer <"$TTY" || answer=""
      case "$answer" in y|Y|yes|Yes|YES) bind="127.0.0.1" ;; esac
    fi
  fi

  say ""
  say "  cloudflared connects out to Cloudflare and serves tagave at $PUBLIC_URL;"
  say "  no port is opened on this computer or your router. Everyone who opens that"
  say "  address, at home too, streams through Cloudflare. In the Cloudflare dashboard,"
  say "  the tunnel's Published application route has the Service URL http://app:3000."
  say "  - tagave's address becomes $PUBLIC_URL (PUBLIC_URL)."
  say "  - The first account can no longer be made over plain http (ALLOW_INSECURE_HTTP=false):"
  say "    its password and setup code go over https only."
  [ -z "$keep_old" ] || say "  - $keep_old keeps working for password sign-in (ALLOWED_ORIGINS)."
  [ -z "$drop_old" ] || say "  - $drop_old stops working for sign-in: over https the session cookie is Secure, and browsers drop it over plain http."
  say "  - Passkeys belong to the address they were made at: add your passkeys again at $PUBLIC_URL."
  say "  - A login service (OIDC) needs the redirect URI $PUBLIC_URL/api/auth/callback/oidc."
  if has_player_profile "$env_file"; then
    if [ "$bind" = "127.0.0.1" ]; then
      say "  - The player's port is published on this computer only; phone apps use $PUBLIC_URL."
    elif [ -n "$bind" ]; then
      say "  - The player's port stays published on $bind (TAGAVE_PLAYER_BIND)."
    else
      say "  - The player's port stays published on your network."
    fi
  fi
  say "  - The tunnel token goes in secrets/tunnel-token (readable only by you), never in .env."
  [ "$rootless" != 1 ] || say "  - Docker runs rootless: cloudflared runs as uid 0 in its container, which is you on this computer."
  say "  Remove it any time: ./install-tagave.sh disable-tunnel"
  confirm "Turn on the tunnel?"

  step "Configuring"
  if [ -n "$TUNNEL_TOKEN" ]; then
    write_tunnel_token "$token_file"
    ok "secrets/tunnel-token (readable only by you)"
  else
    ok "secrets/tunnel-token is kept (--tunnel-token-file replaces it)"
  fi
  TUNNEL_TOKEN=""
  if [ "$(id -u)" = 0 ]; then
    chown 65532:65532 "$token_file" || die "could not hand secrets/tunnel-token to cloudflared's user (65532)"
  fi
  profiles="$(env_get COMPOSE_PROFILES "$env_file")"
  if ! has_tunnel_profile "$env_file"; then
    set_env_key "$env_file" COMPOSE_PROFILES "${profiles:+$profiles,}tunnel"
  fi
  set_env_key "$env_file" PUBLIC_URL "$PUBLIC_URL"
  set_env_key "$env_file" ALLOWED_ORIGINS "$new_origins"
  set_env_key "$env_file" TAGAVE_TUNNEL_URL "$TUNNEL_URL"
  set_env_key "$env_file" TAGAVE_TUNNEL_USER "$tunnel_user"
  set_env_key "$env_file" TAGAVE_PLAYER_BIND "$bind"
  # Over the tunnel tagave is https: no first-account setup over plain http
  # on the port that stays published on the network.
  set_env_key "$env_file" ALLOW_INSECURE_HTTP false
  ok "COMPOSE_PROFILES=$(env_get COMPOSE_PROFILES "$env_file"), PUBLIC_URL=$PUBLIC_URL, ALLOWED_ORIGINS=$new_origins, TAGAVE_TUNNEL_URL, TAGAVE_PLAYER_BIND=$bind, ALLOW_INSECURE_HTTP=false in .env"
  validate_compose

  start="app"
  if has_service player; then start="$start player"; fi
  if [ "$NO_START" = "1" ]; then
    step "Configuration written; nothing started (--no-start)"
    # The app first, with its new settings; cloudflared only once it is healthy,
    # and recreated, so it reads the token file as it is now.
    say "  Start it with:  cd $INSTALL_DIR && docker compose up -d --wait $start"
    say "  then:           docker compose up -d --force-recreate tunnel"
    return 0
  fi
  step "Restarting the app, then starting the tunnel"
  compose pull tunnel || die "downloading the cloudflared image failed (see above)."
  # The app (and player) take their new settings first: nothing is public
  # until the app that answers there is the one configured for it.
  # shellcheck disable=SC2086 # service names, one word each
  compose up -d $start || die "docker compose could not restart the app (see above). The tunnel was not started."
  if wait_for app healthy 600; then
    ok "Web app is up"
  else
    compose logs --tail 40 app >&2 || true
    die "the web app did not become healthy after the restart, so the tunnel was not started. The log above says why."
  fi
  # Always recreated: the token file may have changed since a running
  # cloudflared started (a new token now, or on an earlier try that failed).
  compose up -d --no-deps --force-recreate tunnel || die "docker compose could not start the tunnel (see above)."
  sleep 5
  case "$(container_health tunnel)" in
    running|healthy) ;;
    *) compose logs --tail 20 tunnel >&2 || true
       die "cloudflared did not keep running. The log above says why (a wrong token says so); fix it and run this again, or remove it with ./install-tagave.sh disable-tunnel." ;;
  esac
  if ! tunnel_connected; then
    compose logs --tail 20 tunnel >&2 || true
    warn "cloudflared runs but is not connected to Cloudflare yet (after ${TUNNEL_WAIT}s). The log above says why: outbound connections blocked, or a wrong token. Settings > Status shows when it connects; ./install-tagave.sh disable-tunnel removes it."
  elif tunnel_probe "$PUBLIC_URL/api/v1/health"; then
    ok "cloudflared is connected; tagave answers at $PUBLIC_URL"
  else
    ok "cloudflared is connected to Cloudflare"
    say "  $PUBLIC_URL did not answer from here yet. Check the tunnel's Published application"
    say "  route in Cloudflare: hostname ${PUBLIC_URL#https://}, Service URL http://app:3000."
  fi
  [ -z "$(pending_setup_code)" ] || say "  Setup pending: ./install-tagave.sh status shows the setup code"
}

# drop_token_copies: deletes the temp files a killed writer left (this script's
# write_tunnel_token, the updater's writePrivate): a token, or a snapshot with
# .env. Only under the lock. Plain files only, no links. Returns 1, after a
# warning, when one stays or a folder cannot be looked into.
drop_token_copies() {
  local dir file status=0
  for dir in "$INSTALL_DIR/secrets" "$INSTALL_DIR/.updater"; do
    if [ -d "$dir" ] && { [ ! -r "$dir" ] || [ ! -x "$dir" ]; }; then
      warn "could not look for old copies of the tunnel token in $dir"
      status=1
    fi
  done
  for file in "$INSTALL_DIR"/secrets/.tunnel.tmp.* "$INSTALL_DIR"/secrets/.tunnel-token.tmp.* "$INSTALL_DIR"/.updater/.tunnel.tmp.*; do
    if [ ! -f "$file" ] || [ -L "$file" ]; then continue; fi
    rm -f "$file" || { warn "could not delete $file; delete it by hand"; status=1; }
  done
  return "$status"
}

# retire_tunnel_run TOKEN_FILE: deletes what a tunnel run from Settings kept to
# put back later, the snapshot last. A backup that is the only token left (a
# swap cut off halfway) becomes the token again, unless --delete-data.
retire_tunnel_run() {
  local bak="$INSTALL_DIR/secrets/.tunnel-token.bak"
  if [ ! -f "$1" ] && [ "$DELETE_DATA" != "1" ] && [ -f "$bak" ]; then
    mv "$bak" "$1" || return 1
  fi
  rm -f "$bak" "$INSTALL_DIR/secrets/.tunnel-token.new" || return 1
  rm -f "$INSTALL_DIR/.updater/tunnel-snapshot.json"
}

# Removes cloudflared and turns the profile off. PUBLIC_URL stays (the owner
# picks the next address), and so does the token file unless --delete-data.
# Also the way out after a tunnel run from Settings that was cut off or could
# not be rolled back: what it left to put back later goes.
run_disable_tunnel() {
  local env_file token_file profiles public_url bind
  say "${C_BOLD}tagave: remove the Cloudflare Tunnel${C_OFF}"
  case "$INSTALL_DIR" in /*) ;; *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;; esac
  load_install
  tunnel_lock
  migrate_install_env
  env_file="$INSTALL_DIR/.env"
  token_file="$INSTALL_DIR/secrets/tunnel-token"
  check_docker
  if [ "$NO_START" != "1" ]; then
    remove_tunnel_container
  elif [ "$DELETE_DATA" = "1" ]; then
    # nothing is stopped: the token stays while a cloudflared may still use it
    [ -z "$(tunnel_containers)" ] \
      || die "cloudflared still runs and --no-start leaves it running, so its token stays. Nothing changed; run this without --no-start."
  fi
  profiles="$(env_get COMPOSE_PROFILES "$env_file" | tr ',' '\n' | grep -vx tunnel | paste -sd, - || true)"
  set_env_key "$env_file" COMPOSE_PROFILES "$profiles"
  set_env_key "$env_file" TAGAVE_TUNNEL_URL ""
  ok "COMPOSE_PROFILES=$profiles; TAGAVE_TUNNEL_URL cleared"
  # From here an updater that starts must not put an older .env or token back.
  # A copy of the token that stays fails only a run that is to delete it.
  { retire_tunnel_run "$token_file" && { drop_token_copies || [ "$DELETE_DATA" != "1" ]; }; } \
    || die "could not delete what an earlier tunnel run left in $INSTALL_DIR/secrets and $INSTALL_DIR/.updater (see above). Run this again with sudo."
  validate_compose
  public_url="$(env_get PUBLIC_URL "$env_file")"
  say "  PUBLIC_URL stays $public_url, unchanged: tagave answers there only while a tunnel"
  say "  or proxy serves it. To open tagave at another address: ./install-tagave.sh --public-url URL"
  bind="$(env_get TAGAVE_PLAYER_BIND "$env_file")"
  if has_service player; then
    case "$bind" in
      127.0.0.1|localhost|::1|'[::1]')
        say "  The player's port stays on this computer only (TAGAVE_PLAYER_BIND=$bind in .env);"
        say "  empty that line to publish it on your network again." ;;
      ''|0.0.0.0|::|'[::]')
        say "  The player's port is published on every address of this computer (TAGAVE_PLAYER_BIND"
        say "  is ${bind:-empty}); keep it inside your network or VPN." ;;
      *)
        say "  The player's port is published on $bind (TAGAVE_PLAYER_BIND in .env); keep it"
        say "  inside your network or VPN." ;;
    esac
  fi
  if [ "$DELETE_DATA" = "1" ]; then
    rm -f "$token_file"
    ok "Deleted secrets/tunnel-token"
  elif [ -f "$token_file" ]; then
    say "  The tunnel token stays in secrets/tunnel-token, so enable-tunnel picks it up again;"
    say "  --delete-data deletes it."
  fi
  if [ "$NO_START" = "1" ]; then
    ok "The tunnel is off in .env; nothing was stopped (--no-start)"
    return 0
  fi
  if [ "$ROLE" != "files" ]; then
    compose up -d app || die "docker compose could not restart the app (see above)."
  fi
  ok "The tunnel is removed"
}

# ---------------------------------------------------------------------------
# enable-module and disable-module
# ---------------------------------------------------------------------------

# Runs the module state machine of the release's own updater image
# (packages/updater/src/modules.ts, the one Settings > Modules uses) as a
# one-off container: the Docker socket and this folder mounted, on the
# install's network so it can ask the app for its health. A module added in
# a later release needs nothing new here: the catalogue comes with the
# release, signed.
run_module() {
  local action="$1" answer="" extra="" history="" onoff=on
  [ "$action" = "enable-module" ] || onoff=off
  say "${C_BOLD}tagave: turn $onoff the module $MODULE_ID${C_OFF}"
  case "$INSTALL_DIR" in /*) ;; *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;; esac
  load_install
  migrate_install_env
  [ "$ROLE" != "files" ] || die "this computer runs only the file worker; turn modules on on the app computer"
  case "$MODULE_ID" in *[!a-z0-9-]*) die "'$MODULE_ID' is not a module id" ;; esac
  case "$INSTALL_DIR" in *[[:space:]]*) die "the install directory cannot contain spaces for this command" ;; esac
  check_docker
  is_release "$CURRENT" || die "modules come from the signed catalogue of a release, and this install runs '$CURRENT'. Update to a release first."
  if [ ! -f "$INSTALL_DIR/release-manifest.json" ]; then
    apply_release_pins "$CURRENT"
    [ -f "$INSTALL_DIR/release-manifest.json" ] \
      || die "modules need the signed manifest of $CURRENT, and it cannot be checked here ($RELEASE_WHY)."
  fi
  if [ "$action" = "disable-module" ]; then
    if [ "$DELETE_DATA" != "1" ] && [ -n "$TTY" ]; then
      if [ "$MODULE_ID" = "player" ]; then
        say "  Its data: Navidrome's database and, in tagave, the player's library, play counts and connected"
        say "  Last.fm and ListenBrainz accounts. A server of your own in Settings > Playback keeps its data"
        say "  and the accounts. Your listens stay."
      fi
      printf '%s' "Also delete the data of $MODULE_ID? This cannot be undone. (y/N): " >"$TTY"
      IFS= read -r answer <"$TTY" || answer=""
      case "$answer" in y|Y|yes|Yes|YES) DELETE_DATA=1 ;; esac
    fi
    # The player wrote listens into tagave: the person's history, kept unless asked.
    if [ "$MODULE_ID" = "player" ] && [ "$DELETE_DATA" = "1" ] && [ "$DELETE_HISTORY" != "1" ] && [ -n "$TTY" ]; then
      printf '%s' "Also delete the listens the player recorded? Listens you added yourself stay. (y/N): " >"$TTY"
      IFS= read -r answer <"$TTY" || answer=""
      case "$answer" in y|Y|yes|Yes|YES) DELETE_HISTORY=1 ;; esac
    fi
    [ "$DELETE_HISTORY" != "1" ] || [ "$DELETE_DATA" = "1" ] || die "--delete-history goes with --delete-data"
    [ "$DELETE_DATA" != "1" ] || extra="--delete-data"
    [ "$DELETE_HISTORY" != "1" ] || history="--delete-history"
  fi
  [ "$action" = "disable-module" ] || confirm "Turn on $MODULE_ID now?"
  run_updater_cli module "${action%-module}" "$MODULE_ID" ${extra:+"$extra"} ${history:+"$history"} \
    || die "$MODULE_ID was not turned $onoff; the lines above say why (the configuration is as it was unless they say otherwise)."
  ok "$MODULE_ID is $onoff"
}

# run_updater_cli ARGS...: runs cli.js ARGS of the release's own updater image
# (CURRENT, or UPDATER_CLI_VERSION when set: the update's target, whose
# digest apply_release_pins wrote; pinned by its digest when .env has one;
# pulled when missing) as a one-off container: the Docker socket and this
# folder mounted, on the install's network so it can ask the app for its
# health. Returns cli.js's exit status.
UPDATER_CLI_VERSION=""
run_updater_cli() {
  local env_file="$INSTALL_DIR/.env" project image digest
  digest="$(env_get TAGAVE_DIGEST_UPDATER "$env_file")"
  image="$TAGAVE_REGISTRY/tagave-updater:${UPDATER_CLI_VERSION:-$CURRENT}${digest:+@$digest}"
  project="$(env_get COMPOSE_PROJECT_NAME "$env_file")"
  project="${project:-$PROJECT_NAME}"
  # These go into docker run's arguments: only plain names get there.
  local registry_re='^[A-Za-z0-9][A-Za-z0-9./:-]*$' digest_re='^sha256:[0-9a-f]{64}$' project_re='^[a-z0-9][a-z0-9_-]*$'
  local registry_from="$env_file"
  [ -n "$(env_get TAGAVE_REGISTRY "$env_file")" ] || registry_from="the environment"
  [[ $TAGAVE_REGISTRY =~ $registry_re ]] \
    || die "TAGAVE_REGISTRY in $registry_from is not a registry name. Fix it, then run this again."
  [ -z "$digest" ] || [[ $digest =~ $digest_re ]] \
    || die "TAGAVE_DIGEST_UPDATER in $env_file is not an image digest. Fix that line, then run this again."
  [[ $project =~ $project_re ]] \
    || die "COMPOSE_PROJECT_NAME in $env_file is not a project name. Fix that line, then run this again."
  run_limited 30 docker image inspect "$image" >/dev/null 2>&1 || docker pull "$image" >/dev/null \
    || die "could not download $image (see above)."
  docker run --rm \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "$INSTALL_DIR:$INSTALL_DIR" -w "$INSTALL_DIR" \
    -e TAGAVE_INSTALL_DIR="$INSTALL_DIR" \
    --network "${project}_default" \
    --entrypoint node "$image" /opt/tagave/updater/dist/cli.js "$@"
}

# move_music_layout: after an update to TARGET reported healthy, the one-time
# move to the parent music layout, "cli.js music-layout --apply" of the
# target's updater image (it decides, writes the .env keys and starts only
# the music parts on them; it changes nothing it refuses). Only a release
# from FIRST_LAYOUT_RELEASE on has it, and only an install folder without
# whitespace goes into docker run's arguments. Its failure only warns: the
# update itself is done.
move_music_layout() {
  is_release "$TARGET" || return 0
  ! version_lt "$TARGET" "$FIRST_LAYOUT_RELEASE" || return 0
  case "$INSTALL_DIR" in *[[:space:]]*) return 0 ;; esac
  step "Music share layout"
  # A subshell: a die in run_updater_cli (a download that fails) ends only this step.
  if ! ( UPDATER_CLI_VERSION="$TARGET"; run_updater_cli music-layout --apply ); then
    warn "The music share layout was not checked or changed (see above); the update itself is done. Run install-tagave.sh repair to try it again."
  fi
}

# ---------------------------------------------------------------------------
# repair
# ---------------------------------------------------------------------------

REPAIR_DOCKER=ok  # ok, or silent: Docker did not answer within the limit
REPAIR_TOTAL=0    # the parts this computer runs (the updater is not one)
REPAIR_DOWN=0     # how many of them are not running

# Checks the install load_install read, every call bounded. A part is up when
# its container reads healthy, running or starting; anything else, or no
# answer in time, is down. The web app also counts as down when its container
# runs but /api/v1/health does not answer (not asked on the files computer:
# the app runs on the other one).
repair_check() {
  local rc=0 list services service state app_runs=0
  REPAIR_DOCKER=ok; REPAIR_TOTAL=0; REPAIR_DOWN=0
  run_limited "$DOCKER_WAIT" docker version >/dev/null 2>&1 || rc=$?
  if [ "$rc" = 124 ]; then REPAIR_DOCKER=silent; return 0; fi
  list="$(run_limited 10 compose config --services 2>/dev/null)" || list=""
  services="$(printf '%s\n' "$list" | grep -vx updater | grep . || true)"
  # No list (an error, no answer in time, or nothing in it) is not healthy:
  # say so, and carry on as a re-run did before this check.
  if [ -z "$services" ]; then
    warn "tagave could not check its parts here."
    return 0
  fi
  for service in $services; do
    REPAIR_TOTAL=$((REPAIR_TOTAL + 1))
    state="$(run_limited 10 container_health "$service" 2>/dev/null)" || state="no answer"
    case "$state" in
      healthy|running) [ "$service" != app ] || app_runs=1 ;;
      starting) ;;
      *) REPAIR_DOWN=$((REPAIR_DOWN + 1)) ;;
    esac
  done
  # A starting app may not answer yet, so only a running one is asked.
  if [ "$app_runs" = 1 ] && [ "$ROLE" != "files" ] && command -v curl >/dev/null 2>&1; then
    run_limited 10 curl -fsS --max-time 5 "${APP_URL:-http://127.0.0.1:${PORT:-3100}}/api/v1/health" >/dev/null 2>&1 \
      || REPAIR_DOWN=$((REPAIR_DOWN + 1))
  fi
}

# The updater image of this install has "cli.js repair": a release from
# FIRST_REPAIR_RELEASE on (not latest or edge), and an install folder without
# whitespace (it goes into docker run's arguments as is). When not, sets
# REPAIR_WHY_NOT to version or space.
REPAIR_WHY_NOT=""
repair_supported() {
  REPAIR_WHY_NOT=""
  if ! is_release "$CURRENT" || version_lt "$CURRENT" "$FIRST_REPAIR_RELEASE"; then REPAIR_WHY_NOT=version; return 1; fi
  case "$INSTALL_DIR" in *[[:space:]]*) REPAIR_WHY_NOT=space; return 1 ;; esac
}

# A re-run of the installer on an install: when parts are down, repair (with
# --repair, or a yes on the terminal) or stop with exit 3 (no terminal or
# --yes). When all run, or the answer is no, or this install cannot run the
# repair (repair_supported), it carries on as before with the settings it
# had, and the re-run starts the parts.
check_existing_install() {
  local env_file="$INSTALL_DIR/.env" answer="" finding
  # An .env from before the installer recorded the role: nothing to check by.
  case "$(env_get TAGAVE_ROLE "$env_file")" in all|app|files) ;; *) return 0 ;; esac
  local role="$ROLE" port="$PORT" db_host="$DB_HOST" app_url="$APP_URL" current="$CURRENT" registry="$TAGAVE_REGISTRY"
  load_install
  repair_check
  [ "$REPAIR_DOCKER" != "silent" ] || docker_silent
  if [ "$REPAIR_DOWN" -gt 0 ] && ! repair_supported; then
    if [ "$REPAIR_WHY_NOT" = space ]; then
      say "The repair can't run from a folder whose name has a space, so the installer starts the parts as usual."
    else
      say "This tagave version can't repair itself yet, so the installer starts the parts as usual."
    fi
  elif [ "$REPAIR_DOWN" -gt 0 ]; then
    finding="tagave is installed here, but ${REPAIR_DOWN} of ${REPAIR_TOTAL} parts aren't running."
    if [ "$REPAIR" = "1" ]; then
      say "$finding"
      run_repair
    elif [ -n "$TTY" ]; then
      printf '%s Repair it now? (Y/n) ' "$finding" >"$TTY"
      IFS= read -r answer <"$TTY" || answer=""
      case "$answer" in n|N|no|No|NO) ;; *) run_repair ;; esac
    else
      say "$finding" >&2
      say "Run again with --repair" >&2
      exit 3
    fi
  fi
  # what load_install set must not override this run's flags
  ROLE="$role"; PORT="$port"; DB_HOST="$db_host"; APP_URL="$app_url"; CURRENT="$current"; TAGAVE_REGISTRY="$registry"
}

# Runs "cli.js repair" of the release's updater image (the Repair button's
# repair) and exits with its outcome: 0 repaired (its last line is the
# headline), 4 waiting on the music share (cli.js prints how it ends), 5 needs
# the owner, 1 otherwise. An updater without "cli.js repair" (exit 2, a usage
# error) gets the plain reason.
run_repair() {
  local rc=0
  step "Repairing tagave"
  if ! repair_supported; then
    [ "$REPAIR_WHY_NOT" != space ] || die "$REPAIR_SPACE"
    die "$REPAIR_TOO_OLD"
  fi
  # With the updater installed, its service takes over a waiting repair
  # (.updater/repair.json); a second watcher here could start the parts twice.
  local wait="$REPAIR_WAIT"
  if [ -n "$wait" ] && has_updater_profile "$INSTALL_DIR/.env"; then
    say "The updater keeps watching the music share, so --wait is not needed here."
    wait=""
  fi
  run_updater_cli repair ${wait:+--wait "$wait"} || rc=$?
  case "$rc" in
    0) exit 0 ;;
    2) die "$REPAIR_TOO_OLD" ;;
    4) exit 4 ;;
    5) exit 5 ;;
    *) exit 1 ;;
  esac
}

# The repair command: reads the install, checks that Docker answers, and
# repairs. It writes, reconfigures and starts nothing else.
run_repair_command() {
  say "${C_BOLD}tagave: repair${C_OFF}"
  case "$INSTALL_DIR" in /*) ;; *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;; esac
  load_install
  check_docker
  run_repair
}

case "$COMMAND" in
  install) main ;;
  enable-module)   run_module enable-module ;;
  disable-module)  run_module disable-module ;;
  update)  run_update ;;
  status)  run_status ;;
  repair)  run_repair_command ;;
  enable-updater)  run_enable_updater ;;
  disable-updater) run_disable_updater ;;
  enable-player)   run_enable_player ;;
  disable-player)  run_disable_player ;;
  enable-tunnel)   run_enable_tunnel ;;
  disable-tunnel)  run_disable_tunnel ;;
esac
