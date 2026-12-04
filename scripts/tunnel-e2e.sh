#!/usr/bin/env bash
# tunnel-e2e.sh - remote access end to end, through a real Cloudflare Quick
# Tunnel (cloudflared --url, no Cloudflare account; the address is a random
# https://<name>.trycloudflare.com). Manual, not a CI gate: it needs Docker and
# the internet, and it puts a throwaway tagave on a public address for a few
# minutes (no owner exists until the test makes one with the setup code).
#
# It builds the app and worker images from HEAD (git archive, so local
# node_modules and untracked files stay out), starts tagave with the bundled
# player, a file worker and a two-track test library made with ffmpeg, starts
# the tunnel, reads its address from the log and then checks, through the
# tunnel only:
#
#   1. GET /api/v1/auth/setup-required says setupCodeRequired: true; setup
#      without the code is refused (403); setup with the code from
#      `tagave-doctor setup-code` in the app container creates the owner;
#   2. two wrong sign-ins sent with X-Forwarded-For: 1.2.3.4 are logged under
#      this computer's public address (as Cloudflare sees it), not 1.2.3.4;
#   3. the Subsonic gateway: ping with the owner's phone password is ok, and
#      stream with Range: bytes=0-1023 answers 206 with 1024 bytes;
#   4. /api/v1/player/stream/<track> with the session and a range answers 206;
#   5. /api/v1/internal/updater/versions answers 404 through the tunnel, while
#      a direct unsigned call inside the app container gets 401 (the app has
#      TAGAVE_UPDATER_URL, so the 404 comes from the guard, not a missing updater).
#
# Nothing secret is printed or put in a command line: the setup code,
# passwords, phone tokens and cookies stay in shell variables and in files in
# a mode-700 temp folder (written by shell builtins, read by curl
# --data-binary @FILE and jq --rawfile), which is removed at the end.
#
#   TUNNEL_E2E_TAG     optional: tag of the images to use or build (default:
#                      the current commit); images that existed are kept
#   TUNNEL_E2E_KEEP=1  leave everything up and print the commands that remove
#                      it (compose down, and the images this run built)
#
# Everything it creates is named rtunneltest-*: the compose project
# rtunneltest-<random> (containers, one network, the volumes music and
# player-data) and, unless they existed, the images rtunneltest-app:<tag> and
# rtunneltest-worker:<tag>. It pulls postgres:16, deluan/navidrome:0.64.0 and
# the pinned cloudflare/cloudflared when they are missing and leaves them.
set -euo pipefail

cd "$(dirname "$0")/.."

for tool in docker curl jq git openssl dig; do
  command -v "$tool" >/dev/null 2>&1 || { echo "tunnel-e2e: needs $tool" >&2; exit 2; }
done

TUNNEL_E2E_PROJECT="rtunneltest-$(openssl rand -hex 4)"
TUNNEL_E2E_TAG="${TUNNEL_E2E_TAG:-$(git rev-parse --short HEAD)}"
TUNNEL_E2E_APP_SECRET="$(openssl rand -hex 32)"
TUNNEL_E2E_PLAYER_PASSWORD="$(openssl rand -hex 16)"
TUNNEL_E2E_PLAYER_KEY="$(openssl rand -hex 16)"
TUNNEL_E2E_PUBLIC_URL=""
export TUNNEL_E2E_PROJECT TUNNEL_E2E_TAG TUNNEL_E2E_APP_SECRET TUNNEL_E2E_PLAYER_PASSWORD TUNNEL_E2E_PLAYER_KEY TUNNEL_E2E_PUBLIC_URL

compose() { docker compose -f e2e/tunnel/compose.yml "$@"; }

built=()
for img in app worker; do
  docker image inspect "rtunneltest-$img:$TUNNEL_E2E_TAG" >/dev/null 2>&1 || built+=("rtunneltest-$img:$TUNNEL_E2E_TAG")
done

work="$(mktemp -d "${TMPDIR:-/tmp}/rtunneltest.XXXXXX")"
chmod 700 "$work"

# The setup code is in the app's log; anything printed from it goes through here.
redact() { sed -E 's/(Setup code: )[A-Z0-9-]+/\1[redacted]/g'; }

cleanup() {
  status=$?
  rm -rf "$work"
  if [ "$status" -ne 0 ]; then
    echo "tunnel-e2e: failed; the last log lines:" >&2
    compose logs --no-color --tail 40 app worker player tunnel 2>&1 | redact >&2 || true
  fi
  if [ "${TUNNEL_E2E_KEEP:-}" = "1" ]; then
    echo "tunnel-e2e: kept. Remove it with:"
    echo "  TUNNEL_E2E_PROJECT=$TUNNEL_E2E_PROJECT TUNNEL_E2E_NET=$TUNNEL_E2E_NET TUNNEL_E2E_TAG=$TUNNEL_E2E_TAG TUNNEL_E2E_APP_SECRET=x TUNNEL_E2E_PLAYER_PASSWORD=x TUNNEL_E2E_PLAYER_KEY=x docker compose -f e2e/tunnel/compose.yml --profile seed down -v --remove-orphans"
    if [ "${#built[@]}" -gt 0 ]; then echo "  docker image rm ${built[*]}"; fi
    exit "$status"
  fi
  compose --profile seed down -v --remove-orphans >/dev/null 2>&1 || true
  if [ "${#built[@]}" -gt 0 ]; then docker image rm "${built[@]}" >/dev/null 2>&1 || true; fi
  exit "$status"
}

# A private /24 that no other Docker network uses (as scripts/mc-e2e.sh).
taken="$(docker network ls -q | xargs docker network inspect --format '{{range .IPAM.Config}}{{.Subnet}} {{end}}' 2>/dev/null || true)"
TUNNEL_E2E_NET=""
for _ in 1 2 3 4 5 6 7 8; do
  a=$((28 + RANDOM % 4))
  b=$((RANDOM % 256))
  case " $taken " in
    *" 172.$a.$b.0/"* | *" 172.$a.0.0/16 "*) ;;
    *) TUNNEL_E2E_NET="172.$a.$b"; break ;;
  esac
done
if [ -z "$TUNNEL_E2E_NET" ]; then
  echo "tunnel-e2e: no free subnet found" >&2
  exit 2
fi
export TUNNEL_E2E_NET
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

echo "tunnel-e2e: project $TUNNEL_E2E_PROJECT on $TUNNEL_E2E_NET.0/24"

# ---- images, from HEAD only --------------------------------------------------
if [ "${#built[@]}" -gt 0 ]; then
  echo "tunnel-e2e: building ${built[*]} from $(git rev-parse --short HEAD)"
  mkdir "$work/src"
  git archive HEAD | tar -x -C "$work/src"
  for img in "${built[@]}"; do
    kind="${img#rtunneltest-}"; kind="${kind%%:*}"
    docker build -q -f "$work/src/docker/$kind.Dockerfile" --build-arg "GIT_SHA=$(git rev-parse HEAD)" -t "$img" "$work/src" >/dev/null
  done
  rm -rf "$work/src"
fi

# ---- the stack ---------------------------------------------------------------
compose run --rm -T seed >/dev/null
echo "tunnel-e2e: test library written"

compose up -d tunnel >/dev/null 2>&1
url=""
for _ in $(seq 1 60); do
  url="$(compose logs --no-color tunnel 2>&1 | grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' | head -1 || true)"
  [ -n "$url" ] && break
  sleep 2
done
if [ -z "$url" ]; then
  echo "tunnel-e2e: cloudflared printed no trycloudflare.com address" >&2
  exit 1
fi
TUNNEL_E2E_PUBLIC_URL="$url"
export TUNNEL_E2E_PUBLIC_URL
HOST="${url#https://}"
echo "tunnel-e2e: tunnel up (a trycloudflare.com address)"

compose up -d --wait app >/dev/null
compose up -d worker >/dev/null
echo "tunnel-e2e: tagave is up"

# The new name resolves at Cloudflare first; ask 1.1.1.1 and pin it, so a
# local resolver's cached "no such name" cannot get in the way.
ip=""
for _ in $(seq 1 60); do
  ip="$(dig +short @1.1.1.1 "$HOST" A 2>/dev/null | grep -E '^[0-9.]+$' | head -1 || true)"
  [ -n "$ip" ] && break
  sleep 2
done
if [ -z "$ip" ]; then
  echo "tunnel-e2e: the tunnel's name did not resolve" >&2
  exit 1
fi
jar="$work/cookies"
: >"$jar"
tc() { curl -sS --max-time 60 --resolve "$HOST:443:$ip" "$@"; }
# GET/POST through the tunnel: status code to stdout, body to $work/body
call() {
  local method="$1" path="$2"; shift 2
  tc -o "$work/body" -w '%{http_code}' -X "$method" -b "$jar" -c "$jar" -H "origin: $url" "$@" "$url$path"
}
json() { call "$1" "$2" -H 'content-type: application/json' --data-binary "$3"; }
# json_file METHOD PATH FILE: the same, the body read from FILE (for bodies with a secret in them)
json_file() { call "$1" "$2" -H 'content-type: application/json' --data-binary "@$3"; }
# secret NAME VALUE: VALUE, without a newline, into $work/NAME (mode 600). printf
# is a shell builtin, so no process gets VALUE as an argument.
secret() { ( umask 077; printf '%s' "$2" >"$work/$1" ); }

for _ in $(seq 1 60); do
  [ "$(call GET /api/v1/health 2>/dev/null || true)" = "200" ] && break
  sleep 2
done

failures=0
check() {
  local name="$1" ok="$2" detail="${3:-}"
  if [ "$ok" = "1" ]; then echo "ok   $name"; else echo "FAIL $name${detail:+ - $detail}"; failures=$((failures + 1)); fi
}
is() { [ "$1" = "$2" ] && echo 1 || echo 0; }
# 1 when $1 matches the extended regex $2 (no `case` in $(...): bash 3.2 cannot parse it)
like() { printf '%s' "$1" | grep -Eqx "$2" && echo 1 || echo 0; }

# ---- 1. setup needs the code through the tunnel ------------------------------
code="$(call GET /api/v1/auth/setup-required)"
check "setup-required: setupRequired true, setupCodeRequired true" \
  "$(jq -r 'if .setupRequired == true and .setupCodeRequired == true then 1 else 0 end' "$work/body" 2>/dev/null || echo 0)" "HTTP $code"

email="owner-$(openssl rand -hex 3)@example.test"
secret password "$(openssl rand -hex 12)-pw"
# setup_body [code]: the setup request in $work/setup.json, with the code in
# $work/setup-code when asked for; the password and code come from their files.
setup_body() {
  if [ "${1:-}" = code ]; then
    ( umask 077; jq -nc --arg e "$email" --rawfile p "$work/password" --rawfile c "$work/setup-code" \
      '{email: $e, password: $p, displayName: "Tunnel Owner", contactString: $e, setupCode: $c}' >"$work/setup.json" )
  else
    ( umask 077; jq -nc --arg e "$email" --rawfile p "$work/password" \
      '{email: $e, password: $p, displayName: "Tunnel Owner", contactString: $e}' >"$work/setup.json" )
  fi
}
setup_body
code="$(json_file POST /api/v1/auth/setup "$work/setup.json")"
check "setup without the code: 403 Setup code required" \
  "$( [ "$code" = 403 ] && jq -e '.title == "Setup code required"' "$work/body" >/dev/null 2>&1 && echo 1 || echo 0)" "HTTP $code"

( umask 077; compose exec -T app node packages/doctor/dist/cli.js setup-code | tr -d '\r' | tail -1 | tr -d '\n' >"$work/setup-code" )
check "tagave-doctor setup-code prints a code" "$(grep -Eqx '[A-Z0-9]{4}-[A-Z0-9]{4}' "$work/setup-code" && echo 1 || echo 0)"
setup_body code
code="$(json_file POST /api/v1/auth/setup "$work/setup.json")"
rm -f "$work/setup-code" "$work/setup.json"
check "setup with the code: 201, owner created" "$(is "$code" 201)" "HTTP $code"
if [ "$code" != 201 ]; then exit 1; fi

# ---- 2. X-Forwarded-For from the client is not trusted ------------------------
tc -o "$work/trace" "$url/cdn-cgi/trace" || true
runner_ip="$(sed -n 's/^ip=//p' "$work/trace" | head -1)"
if [ -z "$runner_ip" ]; then
  runner_ip="$(tc https://cloudflare.com/cdn-cgi/trace 2>/dev/null | sed -n 's/^ip=//p' | head -1 || true)"
fi
check "this computer's public address, as Cloudflare sees it" "$( [ -n "$runner_ip" ] && echo 1 || echo 0)"
for _ in 1 2; do
  wrong="$(tc -o /dev/null -w '%{http_code}' -X POST -H "origin: $url" -H 'content-type: application/json' \
    -H 'x-forwarded-for: 1.2.3.4' --data-binary "$(jq -nc --arg e "$email" '{email: $e, password: "not the password at all"}')" \
    "$url/api/auth/sign-in/email")"
  check "wrong sign-in with X-Forwarded-For: 1.2.3.4 refused" "$(like "$wrong" '401|403')" "HTTP $wrong"
done
sleep 1
compose logs --no-color --no-log-prefix app 2>/dev/null | grep '"url":"/api/auth/sign-in/email"' \
  | grep -Eo '"remoteAddress":"[^"]*"' | sed 's/"remoteAddress":"//; s/"$//' >"$work/signin-ips" || true
logged="$(wc -l <"$work/signin-ips" | tr -d ' ')"
as_runner="$(grep -cxF "$runner_ip" "$work/signin-ips" || true)"
as_spoof="$(grep -cxF '1.2.3.4' "$work/signin-ips" || true)"
check "the app log has both sign-ins under this computer's address, none under 1.2.3.4" \
  "$( [ "$logged" -ge 2 ] && [ "$as_runner" -ge 2 ] && [ "$as_spoof" = 0 ] && echo 1 || echo 0)" \
  "$logged logged, $as_runner as this computer, $as_spoof as 1.2.3.4, others: $(grep -vxF "$runner_ip" "$work/signin-ips" | sort -u | tr '\n' ' ')"
echo "     (the app logged them under $(sort -u "$work/signin-ips" | tr '\n' ' '))"

# ---- the library: scanned by the worker --------------------------------------
call GET /api/v1/libraries >/dev/null
library="$(jq -r '.data[0].id' "$work/body")"
code="$(json POST "/api/v1/libraries/$library/scan-roots" '{"path":"/mnt/music","displayName":"Tunnel test","writable":false}')"
root="$(jq -r '.id // empty' "$work/body")"
check "scan root added" "$( [ "$code" = 201 ] && [ -n "$root" ] && echo 1 || echo 0)" "HTTP $code"
psql() { compose exec -T db psql -U e2e -d e2e -tAq -c "$1" | tr -d '\r'; }
for _ in $(seq 1 60); do
  [ "$(psql "select validation_status from scan_roots where id = '$root'")" != pending ] && break
  sleep 2
done
code="$(json POST "/api/v1/libraries/$library/scan-roots/$root/scan" '{}')"
check "scan started" "$(like "$code" '2[0-9][0-9]')" "HTTP $code"
track=""
for _ in $(seq 1 90); do
  track="$(psql "select lt.id from local_tracks lt join local_albums la on la.id = lt.local_album_id
    where la.library_id = '$library' order by lt.track_no limit 1" | head -1)"
  [ -n "$track" ] && [ "$(psql "select count(*) from local_tracks")" -ge 2 ] && break
  track=""
  sleep 2
done
check "the worker scanned the two tracks" "$( [ -n "$track" ] && echo 1 || echo 0)"

# ---- 3. the Subsonic gateway, as a phone app ---------------------------------
phone="$(openssl rand -hex 10)-phone"
secret phone "$phone"
( umask 077; jq -nc --rawfile p "$work/phone" '{password: $p}' >"$work/phone.json" )
code="$(json_file PUT /api/v1/me/listening/phone-password "$work/phone.json")"
rm -f "$work/phone" "$work/phone.json"
user="$(jq -r '.account.username // empty' "$work/body")"
check "phone password set" "$( [ "$code" = 200 ] && [ -n "$user" ] && echo 1 || echo 0)" "HTTP $code"
subsonic() {
  local method="$1"; shift
  local salt; salt="$(openssl rand -hex 6)"
  # the token works with its salt as a password would: it goes to curl in a file
  secret token "$(printf '%s%s' "$phone" "$salt" | openssl md5 -r | cut -d' ' -f1)"
  tc -G "$@" --data-urlencode "u=$user" --data-urlencode "t@$work/token" --data-urlencode "s=$salt" \
    --data-urlencode v=1.16.1 --data-urlencode c=tunnel-e2e --data-urlencode f=json "$url/rest/$method"
}
ping="$(subsonic ping.view -o "$work/body" -w '%{http_code}' || true)"
check "gateway ping with the phone password: status ok" \
  "$(jq -r 'if ."subsonic-response".status == "ok" then 1 else 0 end' "$work/body" 2>/dev/null || echo 0)" "HTTP $ping"
song=""
for _ in $(seq 1 60); do
  subsonic search3.view --data-urlencode 'query=""' --data-urlencode songCount=5 -o "$work/body" >/dev/null || true
  song="$(jq -r '."subsonic-response".searchResult3.song[0].id // empty' "$work/body" 2>/dev/null || true)"
  [ -n "$song" ] && break
  sleep 2
done
check "the player has the library (a song through the gateway)" "$( [ -n "$song" ] && echo 1 || echo 0)"
code="$(subsonic stream.view --data-urlencode "id=$song" --data-urlencode format=raw -H 'range: bytes=0-1023' -o "$work/audio" -w '%{http_code}' || true)"
bytes="$(wc -c <"$work/audio" | tr -d ' ')"
check "gateway stream with Range: bytes=0-1023: 206 and 1024 bytes" "$( [ "$code" = 206 ] && [ "$bytes" = 1024 ] && echo 1 || echo 0)" "HTTP $code, $bytes bytes"

# ---- 4. the web player's stream, with the session -----------------------------
code=""
for _ in $(seq 1 30); do
  code="$(tc -o "$work/audio" -w '%{http_code}' -b "$jar" -H 'range: bytes=0-1023' "$url/api/v1/player/stream/$track?format=original" || true)"
  [ "$code" != 409 ] && break
  sleep 3
done
bytes="$(wc -c <"$work/audio" | tr -d ' ')"
check "/api/v1/player/stream with the session and a range: 206" "$(is "$code" 206)" "HTTP $code, $bytes bytes"

# ---- 5. the updater's internal route is not public ----------------------------
# The app has TAGAVE_UPDATER_URL, so a direct private call reaches the
# signature check (401 unsigned); through the tunnel the guard answers 404.
direct="$(compose exec -T app node -e "fetch('http://127.0.0.1:3000/api/v1/internal/updater/versions').then((r) => console.log(r.status), () => console.log('none'))" | tr -d '\r' | tail -1)"
check "/api/v1/internal/updater/versions direct and unsigned, inside the app container: 401" "$(is "$direct" 401)" "HTTP $direct"
code="$(call GET /api/v1/internal/updater/versions)"
check "/api/v1/internal/updater/versions through the tunnel: 404" "$(is "$code" 404)" "HTTP $code"

if [ "$failures" -gt 0 ]; then
  echo "tunnel-e2e: $failures check(s) failed" >&2
  exit 1
fi
echo "tunnel-e2e: all checks passed"
