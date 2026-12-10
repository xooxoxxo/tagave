# shellcheck shell=sh
# tagave: from here on this is not dist's own script. release.mjs puts this
# file in place of its last line.

# No record for dist's updater in ~/.config/tagave: the updater is not used.
# shellcheck disable=SC2034
INSTALL_UPDATER=0

# macOS 14 has no sha256sum, and the download would go unchecked.
if ! command -v sha256sum >/dev/null 2>&1 && command -v shasum >/dev/null 2>&1; then
    sha256sum() { shasum -a 256 "$@"; }
fi

tagave_check_macos() {
    [ "$(uname -s)" = Darwin ] || return 0
    _macos="$(sw_vers -productVersion)"
    if ! echo "$_macos" | awk -F. '{ exit !($1 > 14 || ($1 == 14 && $2 >= 2)) }'; then
        echo "tagave needs macOS 14.2 or later. This is macOS $_macos." >&2
        return 1
    fi
}

tagave_check_alsa() {
    [ "$(uname -s)" = Linux ] || return 0
    _libraries="$(PATH="$PATH:/usr/sbin:/sbin" ldconfig -p 2>/dev/null)" || return 0
    case "$_libraries" in
        *libasound.so.2*) return 0 ;;
    esac
    cat >&2 <<'EOF'

libasound.so.2 is missing. tagave does not start without it. Install:
    Debian 13, Ubuntu 24.04 and later: libasound2t64
    Debian 12, Ubuntu 22.04: libasound2
    Fedora, Arch: alsa-lib
    openSUSE: libasound2
EOF
}

tagave_install() {
    tagave_check_macos || exit 1
    download_binary_and_run_installer "$@" || exit 1
    tagave_check_alsa
}

tagave_install "$@"
