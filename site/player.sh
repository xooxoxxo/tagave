#!/bin/sh
# Download the packaged player. Before its first publication, build the released source.
set -eu

install_player() {
    dir=$(mktemp -d)
    trap 'rm -rf "$dir"' EXIT
    release=https://github.com/xooxoxxo/tagave/releases/download/cli-v0.1.0
    status=$(curl -sSL --retry 2 -w '%{http_code}' -o "$dir/installer" "$release/tagave-installer.sh")
    case "$status" in
        200) sh "$dir/installer" "$@"; return ;;
        404) ;;
        *) echo "Could not download the tagave player (HTTP $status). Try again later." >&2; return 1 ;;
    esac

    echo "The first packaged player is awaiting publication. Building the v0.44.0 source requires Git, Rust (rustup), CMake and a C++ compiler." >&2
    if [ "$#" -gt 0 ]; then
        echo "Package installer options are available once the packaged player is published." >&2
        return 1
    fi
    for tool in git rustup cmake c++; do
        if ! command -v "$tool" >/dev/null 2>&1; then
            echo "Missing $tool. See https://tagave.app/docs/terminal-player/ for installation requirements." >&2
            return 1
        fi
    done
    git -c advice.detachedHead=false clone --quiet --depth 1 --branch v0.44.0 https://github.com/xooxoxxo/tagave.git "$dir/source"
    if [ "$(git -C "$dir/source" rev-parse HEAD)" != c031afeb8e06ef640ce6301b9636461b2db220c3 ]; then
        echo "The source does not match the v0.44.0 release." >&2
        return 1
    fi
    cd "$dir/source/cli"
    rustup run --install 1.100.1 cargo install --locked --path crates/tagave
}

install_player "$@"
