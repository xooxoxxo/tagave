# tagave CLI

The tagave CLI ships with its first release.

Play music from your tagave server in a terminal.

## Install

Homebrew (macOS, Linux):

```sh
brew install xooxoxxo/tap/tagave
```

Installer script (macOS 14.2+, Linux glibc):

```sh
curl -fsSL https://github.com/xooxoxxo/tagave/releases/latest/download/tagave-installer.sh | sh
```

## Sign in

```sh
tagave login https://music.example.com
```

## Play

```sh
tagave play album "kind of blue"
tagave pause
tagave next
tagave now
tagave
```

`tagave` with no arguments opens the now-playing screen.

## Build from source

Needs Rust (rustup installs the release named in `rust-toolchain.toml`), CMake, and on Linux the ALSA headers (`libasound2-dev`).

```sh
cd cli
cargo build --release
```
