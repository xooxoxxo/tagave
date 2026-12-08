#!/usr/bin/env bash
# Signs and notarizes the macOS binaries inside the release archives. Only the
# `sign` job of cli-release.yml runs this; it never runs the binaries.
#
#   sign-macos.sh secrets            names the Apple secrets that are missing
#   sign-macos.sh keychain           puts the certificate into a temporary keychain
#   sign-macos.sh sign <in> <out>    <in>/tagave-*-apple-darwin.tar.xz, signed, to <out>
#   sign-macos.sh cleanup            removes the keychain and the key files
#
# From the environment: APPLE_DEVELOPER_ID_P12 (base64) and
# APPLE_DEVELOPER_ID_PASSWORD for `keychain`; APPLE_API_KEY_ID,
# APPLE_API_ISSUER and APPLE_API_KEY_P8 (the file's text) for `sign`.
#
# No entitlements: playing through CoreAudio and the login keychain need none
# under the hardened runtime.
set -euo pipefail
umask 077

identifier=dev.tagave.cli
targets=(aarch64-apple-darwin x86_64-apple-darwin)
private="${RUNNER_TEMP:?RUNNER_TEMP is not set}/tagave-signing"
keychain="$private/signing.keychain-db"

fail() { echo "sign-macos: $*" >&2; exit 1; }

# The environment cli-signing has the same rule; this holds without it too.
check_ref() {
  [[ "${GITHUB_REF:-}" =~ ^refs/heads/(main|cli-build/.+)$ ]] \
    || fail "signs only from main and cli-build/**, not from ${GITHUB_REF:-an unknown ref}"
}

need() {
  local name missing=()
  for name in "$@"; do
    [ -n "${!name:-}" ] || missing+=("$name")
  done
  [ "${#missing[@]}" -eq 0 ] \
    || fail "the macOS binaries cannot be signed. Missing secrets in the environment cli-signing: ${missing[*]}"
}

make_keychain() {
  need APPLE_DEVELOPER_ID_P12 APPLE_DEVELOPER_ID_PASSWORD
  local password
  mkdir -p "$private"
  password="$(openssl rand -hex 24)"
  printf '%s' "$APPLE_DEVELOPER_ID_P12" | base64 -D >"$private/certificate.p12" \
    || fail "APPLE_DEVELOPER_ID_P12 is not base64"
  security create-keychain -p "$password" "$keychain"
  security set-keychain-settings -lut 3600 "$keychain"
  security unlock-keychain -p "$password" "$keychain"
  security import "$private/certificate.p12" -k "$keychain" -f pkcs12 \
    -P "$APPLE_DEVELOPER_ID_PASSWORD" -T /usr/bin/codesign >/dev/null
  rm -f "$private/certificate.p12"
  # Lets codesign use the key without a dialog.
  security set-key-partition-list -S apple-tool:,apple: -s -k "$password" "$keychain" >/dev/null
  # codesign looks for the certificate chain in the search list. The runner is
  # thrown away after the job; deleting the keychain takes it off the list.
  security list-keychains -d user -s "$keychain" login.keychain-db
}

# notarize <zip>: waits for Apple's answer, and prints Apple's log unless it is Accepted.
notarize() {
  local key="$private/api-key.p8" answer id status
  printf '%s\n' "$APPLE_API_KEY_P8" >"$key"
  local login=(--key "$key" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER")
  # A team's first submissions can take hours.
  answer="$(xcrun notarytool submit "$1" "${login[@]}" --wait --timeout 4h --output-format json)" || true
  id="$(jq -r '.id // empty' <<<"$answer" 2>/dev/null || true)"
  status="$(jq -r '.status // empty' <<<"$answer" 2>/dev/null || true)"
  if [ "$status" != Accepted ]; then
    echo "$answer" >&2
    [ -z "$id" ] || xcrun notarytool log "$id" "${login[@]}" >&2 || true
    rm -f "$key"
    fail "notarization: ${status:-no answer}"
  fi
  rm -f "$key"
  echo "sign-macos: notarized, submission $id"
}

# A bare binary cannot be stapled, and `spctl -t exec` only knows apps. This
# asks Apple for the ticket. It can take a moment to be there.
check_notarized() {
  local try
  for try in 1 2 3 4 5 6; do
    if codesign --verify --strict -R="notarized" --check-notarization "$1"; then return 0; fi
    echo "sign-macos: no ticket yet ($try)" >&2
    sleep 20
  done
  fail "Apple has no notarization ticket for $1"
}

sign() {
  need APPLE_API_KEY_ID APPLE_API_ISSUER APPLE_API_KEY_P8
  local in="$1" out="$2" work="$private/work" target folder binary identity about
  mkdir -p "$out" "$work/submit"

  identity="$(security find-identity -v -p codesigning "$keychain" \
    | awk '/"Developer ID Application: / { print $2 }' | sort -u)"
  [[ "$identity" =~ ^[0-9A-F]{40}$ ]] \
    || fail "the .p12 must hold exactly one valid Developer ID Application certificate with its key"

  for target in "${targets[@]}"; do
    folder="tagave-$target"
    binary="$work/$folder/tagave"
    tar -xf "$in/$folder.tar.xz" -C "$work"
    { [ -f "$binary" ] && [ ! -L "$binary" ] && [ ! -L "$work/$folder" ]; } || fail "no binary in $folder.tar.xz"
    "$(dirname "$0")/check-binary.sh" "$binary" "$target"
    codesign --force --sign "$identity" --keychain "$keychain" --identifier "$identifier" \
      --options runtime --timestamp "$binary"
    codesign --verify --strict --verbose=2 "$binary"
    about="$(codesign --display --verbose=4 "$binary" 2>&1)"
    grep -q '^CodeDirectory .*flags=0x10000(runtime)' <<<"$about" || fail "$target: no hardened runtime"
    grep -q '^Timestamp=' <<<"$about" || fail "$target: no secure timestamp"
    cp "$binary" "$work/submit/tagave-$target"
  done

  ditto -c -k "$work/submit" "$work/submit.zip"
  notarize "$work/submit.zip"

  for target in "${targets[@]}"; do
    folder="tagave-$target"
    check_notarized "$work/$folder/tagave"
    # The umask above is for the key files; everybody may read what is packed.
    chmod -R u=rwX,go=rX "$work/$folder"
    COPYFILE_DISABLE=1 tar --no-mac-metadata --uid 0 --gid 0 -cJf "$out/$folder.tar.xz" -C "$work" "$folder"
    echo "sign-macos: $folder.tar.xz is signed and notarized"
  done
}

[ "${1:-}" = cleanup ] || check_ref
case "${1:-}" in
  secrets)
    need APPLE_DEVELOPER_ID_P12 APPLE_DEVELOPER_ID_PASSWORD APPLE_API_KEY_ID APPLE_API_ISSUER APPLE_API_KEY_P8 ;;
  keychain) make_keychain ;;
  sign) sign "${2:?sign-macos.sh sign <in> <out>}" "${3:?sign-macos.sh sign <in> <out>}" ;;
  cleanup)
    [ ! -e "$keychain" ] || security delete-keychain "$keychain" || true
    rm -rf "$private" ;;
  *) fail "usage: sign-macos.sh secrets | keychain | sign <in> <out> | cleanup" ;;
esac
