#!/usr/bin/env bash
# Checks what a built tagave needs from the machine it will run on.
#
#   scripts/cli/check-binary.sh <binary> <target triple>
#
# macOS: the architecture, macOS 14.2 as the oldest version, and system
# libraries only. Linux: the architecture, glibc 2.35 or older, and no
# library besides glibc's, libgcc, libstdc++ and ALSA. Both: none of the
# switches that tests use (TAGAVE_TEST). The binary is not run.
set -euo pipefail

binary="${1:?usage: check-binary.sh <binary> <target triple>}"
target="${2:?usage: check-binary.sh <binary> <target triple>}"
max_glibc=2.35
min_macos=14.2

fail() { echo "check-binary: $target: $*" >&2; exit 1; }

case "$target" in
  *-apple-darwin)
    arch="${target%%-*}"
    [ "$arch" = aarch64 ] && arch=arm64
    [ "$(lipo -archs "$binary")" = "$arch" ] || fail "built for $(lipo -archs "$binary")"
    oldest="$(otool -l "$binary" | awk '$1 == "minos" { print $2 }')"
    [ "$oldest" = "$min_macos" ] || fail "needs macOS ${oldest:-unknown}, not $min_macos"
    libraries="$(otool -L "$binary" | awk 'NR > 1 { print $1 }')"
    other="$(grep -Ev '^(/usr/lib/|/System/Library/)' <<<"$libraries" || true)"
    needs="macOS $oldest"
    ;;
  *-unknown-linux-gnu)
    machine="$(readelf -h "$binary" | awk -F: '$1 ~ /Machine/ { print $2 }')"
    case "$target $machine" in
      x86_64*X86-64* | aarch64*AArch64*) ;;
      *) fail "built for $machine" ;;
    esac
    glibc="$(readelf --version-info --wide "$binary" | grep -oE 'GLIBC_[0-9.]+' | sed 's/GLIBC_//' | sort -Vu | tail -n 1)"
    [ -n "$glibc" ] || fail "no glibc version found"
    [ "$(printf '%s\n' "$glibc" "$max_glibc" | sort -V | tail -n 1)" = "$max_glibc" ] \
      || fail "needs glibc $glibc, newer than $max_glibc"
    libraries="$(readelf -d "$binary" | sed -n 's/.*(NEEDED).*\[\(.*\)\].*/\1/p')"
    grep -qx 'libasound.so.2' <<<"$libraries" || fail "does not link libasound.so.2"
    other="$(grep -Ev '^(lib(c|m|dl|rt|pthread)\.so\.[0-9]+|ld-linux.*|libgcc_s\.so\.1|libstdc\+\+\.so\.6|libasound\.so\.2)$' <<<"$libraries" || true)"
    needs="glibc $glibc"
    ;;
  *) fail "unknown target" ;;
esac

[ -z "$other" ] || fail "links $other"
found="$(LC_ALL=C grep -ac TAGAVE_TEST "$binary" || true)"
[ "$found" = 0 ] || fail "contains TAGAVE_TEST"
echo "check-binary: $target needs $needs and:"
echo "$libraries"
