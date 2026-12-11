#!/bin/sh
# Install the server from the latest public server release.
set -eu

install_server() {
    installer=$(mktemp -d)
    trap 'rm -rf "$installer"' EXIT
    curl -fsSL --retry 2 -o "$installer/install-tagave.sh" \
        https://github.com/xooxoxxo/tagave/releases/latest/download/install-tagave.sh
    bash "$installer/install-tagave.sh" "$@"
}

install_server "$@"
