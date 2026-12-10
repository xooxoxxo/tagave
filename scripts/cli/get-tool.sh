#!/usr/bin/env bash
# Downloads a release tool for this machine, checks it against the sha256 below
# and puts the program into a folder.
#
#   scripts/cli/get-tool.sh dist|cargo-about <folder>
#
# Versions were at least 5 days old when chosen: dist 0.34.0 (2026-11-02),
# cargo-about 0.9.3 (2026-10-26). dist's version is also in
# cli/dist-workspace.toml.
set -euo pipefail

tool="${1:-}"
folder="${2:-}"
[ -n "$folder" ] || { echo "usage: get-tool.sh dist|cargo-about <folder>" >&2; exit 2; }

dist=https://github.com/axodotdev/cargo-dist/releases/download/v0.34.0
about=https://github.com/EmbarkStudios/cargo-about/releases/download/0.9.3

case "$tool $(uname -s) $(uname -m)" in
  "dist Darwin arm64")
    url="$dist/cargo-dist-aarch64-apple-darwin.tar.xz"
    sum=d1eec30e63eed23e5a5bd48fe96eae314799811bffca254ec1d2264638ba1890 ;;
  "dist Linux x86_64")
    url="$dist/cargo-dist-x86_64-unknown-linux-musl.tar.xz"
    sum=f274b9889e93333a52cdcab86b93ab04b875b8ef4eebc7f8589514e0aff827e6 ;;
  "dist Linux aarch64")
    url="$dist/cargo-dist-aarch64-unknown-linux-musl.tar.xz"
    sum=aac7d48901f5283b53e136dd0498782c88a3350dfa4a5e88f4c3e0ba7e486eea ;;
  "cargo-about Darwin arm64")
    url="$about/cargo-about-0.9.3-aarch64-apple-darwin.tar.gz"
    sum=45520df8680978a6e7c4023ace0e3f311c73efc208cd68e5a7f4ed4822fa0349 ;;
  "cargo-about Linux x86_64")
    url="$about/cargo-about-0.9.3-x86_64-unknown-linux-musl.tar.gz"
    sum=3ad1e94ea1e63d69d1961f4fb15ccbbe9575d906111f96d2cb4dce6df48f71b4 ;;
  *)
    echo "get-tool: no $tool for $(uname -s) $(uname -m)" >&2
    exit 2 ;;
esac

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl -fsSL --proto '=https' --retry 3 -o "$work/archive" "$url"
echo "$sum  $work/archive" | shasum -a 256 -c - >/dev/null || {
  echo "get-tool: $url does not match its checksum" >&2
  exit 1
}
mkdir -p "$work/out" "$folder"
tar -xf "$work/archive" -C "$work/out" --strip-components 1
mv "$work/out/$tool" "$folder/$tool"
echo "get-tool: $("$folder/$tool" --version)"
