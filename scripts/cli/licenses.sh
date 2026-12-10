#!/usr/bin/env bash
# Writes the licences that go into the release archives to cli/target/licenses:
# the crates, AWS-LC's own file, and the Rust standard library.
#
#   scripts/cli/licenses.sh [path to cargo-about]
#
# Needs the crates downloaded (cargo fetch --locked).
set -euo pipefail

about="${1:-cargo-about}"
cd "$(dirname "$0")/../../cli"
out=target/licenses
mkdir -p "$out"

"$about" generate --frozen --fail --manifest-path crates/tagave/Cargo.toml \
  --config about.toml --output-file "$out/CRATES.txt" about.hbs

# aws-lc-sys bundles C code under several licences; cargo-about splits its file
# and loses some of the copyright lines.
manifest="$(cargo metadata --frozen --format-version 1 \
  | jq -er '.packages[] | select(.name == "aws-lc-sys") | .manifest_path')"
cp "${manifest%/Cargo.toml}/LICENSE" "$out/AWS-LC.txt"

cp "$(rustc --print sysroot)/share/doc/rust/COPYRIGHT-library.html" "$out/RUST-LIBRARY.html"

# Audio code bundled as C and C++ must be named.
for holder in 'Xiph.Org, Skype Limited' 'Signalsmith Audio'; do
  grep -q "$holder" "$out/CRATES.txt" || { echo "licenses: $holder is missing" >&2; exit 1; }
done
chmod 644 "$out"/*
