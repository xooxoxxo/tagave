# tagave CLI

Play music from your tagave server in a terminal.

## Install

```sh
curl -fsSL https://tagave.app/player.sh | sh
```

During the first release, this builds from source until the package is public. See the [terminal player guide](../docs/terminal-player.md#install-on-the-computer-that-will-play) for prerequisites. Once published, the Homebrew command is `brew install xooxoxxo/tap/tagave`.

Once the `cli-v0.1.0` release is public, this command installs the prebuilt player in `~/.local/bin`:

```sh
curl -fsSL https://github.com/xooxoxxo/tagave/releases/download/cli-v0.1.0/tagave-installer.sh | sh
```

macOS: 14.2 or later.

Linux: glibc 2.35 or later (Debian 12, Ubuntu 22.04) and ALSA's `libasound.so.2`:

| System | Package |
|---|---|
| Debian 13, Ubuntu 24.04 and later | `libasound2t64` |
| Debian 12, Ubuntu 22.04, openSUSE | `libasound2` |
| Fedora, Arch | `alsa-lib` |

Homebrew installs `alsa-lib` itself.

For the command reference, queue controls, device handoff and troubleshooting, see the [terminal player guide](../docs/terminal-player.md).

## Sign in

```sh
tagave login https://music.example.com
```

The CLI stores your sign-in in the system keychain when available. Over SSH it can use a private credentials file. If a running player already uses that file, signing in again updates it.

## Play

```sh
tagave play album "kind of blue"
tagave pause
tagave next
tagave now
tagave
```

`tagave` with no arguments opens the now-playing screen.

One player runs per person per machine. Cloned virtual machines that share a machine ID (`/etc/machine-id`) and a home folder count as one machine.

Known limit: when the network stays away for more than 5 seconds after the computer wakes, and another device plays, `tagave play` can go quiet again. `tagave here` moves the music to this computer.

## Build from source

Needs Rust (rustup installs the release named in `rust-toolchain.toml`), CMake, and on Linux the ALSA headers (`libasound2-dev`).

```sh
cd cli
cargo build --release
```
