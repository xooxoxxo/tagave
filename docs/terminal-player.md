# Terminal player

Play an album from your tagave library on a Mac or Linux computer, then use the same terminal for something else. A background player keeps the music going. Other terminal tabs and the web player can control it.

## Install on the computer that will play

You need a tagave account on a server running v0.44.0 or later with the music player enabled. The server and the terminal player can run on different machines. Use the same server address you use in your browser.

Run this on the computer where you want to hear music.

```sh
curl -fsSL https://tagave.app/player.sh | sh
```

The installer uses the packaged player when available. Until the first CLI release is public, it builds the released source. For that build, install Git, Rust via rustup, CMake and a C++ compiler first. Linux also needs ALSA development headers (`libasound2-dev` on Debian or Ubuntu). Cargo places the command in `~/.cargo/bin` by default.

**Homebrew.** Once the first CLI package is published, Homebrew users can install it with one command.

```sh
brew install xooxoxxo/tap/tagave
```

The packages support Apple silicon and Intel on macOS 14.2 or newer, and ARM64 and x86-64 on Linux with glibc 2.35 or newer. The Linux player uses `libasound.so.2`, which Homebrew installs for you. Run `tagave --version` to check the installation.

## Sign in and play an album

```sh
tagave login https://music.example.com
```

1. Replace the example address with your server. Open the link printed by the command in a browser on any device, or scan the QR code when one is shown.
2. Check that the code matches your terminal and the account is yours. Approve the sign-in. If the code expires, run the login command again.
3. When the terminal says **Signed in**, check the account and start an album from your library.

```sh
tagave whoami
tagave search --albums "kind of blue"
tagave play album "kind of blue"
tagave now
```

For a server behind **Cloudflare Access**, get a service-token client ID and secret from the owner. Run `tagave login https://music.example.com --access-client-id YOUR_CLIENT_ID` and enter the secret at the prompt. Then complete the same device-code sign-in. A Cloudflare Tunnel on its own needs only the ordinary login command. [Remote access](remote-access.md)

## Find music and control playback

Search across the library, or choose one filter from `--albums`, `--artists`, `--playlists` or `--tracks`. Play by title or narrow a name to an album, artist, playlist or track. When several names match, the terminal shows numbered choices. Use `--pick 2` to choose the second match or `--first` to take the best match in a script.

| What you want to do | Example |
|---|---|
| Play an artist in random order | `tagave play artist "Nina Simone" --shuffle` |
| Pause, resume or toggle playback | `tagave pause`, `tagave play`, `tagave toggle` |
| Skip forward or back a track | `tagave next`, `tagave prev` |
| Seek to a time or skip ten seconds | `tagave seek 1:30`, `tagave seek +10` |
| Set the volume or lower it five points | `tagave vol 70`, `tagave vol -5` |
| Stop playback | `tagave stop` |

## Use the now-playing screen

Run `tagave` with no arguments. Press **Space** to play or pause, **/** to search, **Tab** for the queue and **v** for devices. Press **L** to switch between column and pane layouts. **?** shows the active key bindings. To change one, run a command such as `tagave config set keys.next x`. **q** closes the screen and leaves the music playing. Use `tagave quit` when you want to stop the background player too.

## Edit the shared queue

Run `tagave queue` to see the numbered entries. The numbers start at 1. Changes follow your account across devices, so list the queue again if another device has edited it.

| Queue action | Example |
|---|---|
| Add a playlist at the end | `tagave queue add playlist "Sunday morning"` |
| Play a track immediately after this one | `tagave queue next track "So What"` |
| Move entry 4 to position 2 | `tagave queue mv 4 2` |
| Play entry 3 | `tagave queue jump 3` |
| Remove entries 5 and 6 | `tagave queue rm 5 6` |
| Clear the queue | `tagave queue clear` |

If another device is playing, clearing the queue keeps its current track and removes the rest. If a newer queue reaches the server before a clear, tagave can refuse the edit. Read the queue again before retrying.

## Move music between devices

Run `tagave devices` to see the names and numbers of your devices. To continue the current queue on a device named Kitchen, run `tagave send Kitchen`. To bring playback back to this computer, run `tagave here`. To start a different album directly on Kitchen, use `tagave play album "Blue Train" --on Kitchen`. Playback controls also accept `--on`, for example `tagave pause --on Kitchen`.

The terminal plays audio on the machine running the background player. If you connect over SSH, use `tagave devices` to choose a device in the room where you want to listen.

## Set sound, appearance and startup

`tagave outputs` lists the audio outputs on this machine. Use `tagave config get KEY` to read a setting and `tagave config set KEY VALUE` to change it. The following commands name the device, set a four-second crossfade and turn on album normalization.

```sh
tagave config set name "Studio Mac"
tagave config set crossfade 4
tagave config set normalize album
tagave config get output
```

Set `output` to a listed output or run `tagave config set output` to use the default. Crossfade accepts 0–12 seconds. Loudness normalization accepts `track`, `album` or `off`. Other settings include `library`, `layout` (`column` or `panes`), `theme.accent`, `theme.dim`, `theme.bg`, `cache_max` (for example `2GB`) and `idle_release` in seconds.

Ordinary playback commands start the background player as needed. For automatic startup at login, preview the service with `tagave service install --dry-run`, then use `tagave service install`. This installs a launchd agent on macOS or a systemd user unit on Linux. Use `tagave service remove` to remove it. To run the player explicitly, use `tagave daemon` in the foreground or `tagave daemon --detach` in the background.

## Use the player in a script

`whoami`, `search`, `now`, `queue`, `devices`, `outputs` and `config get` accept `--json`. For changes as they happen, `tagave events --json` writes one event per line until interrupted.

```sh
tagave search --tracks --json "So What"
tagave now --json
tagave events --json
```

An ambiguous match returns exit code 2, an unavailable player returns 4, a signed-out terminal returns 5 and an offline device returns 6. Run `tagave COMMAND --help` for the options on an individual command.

## Sign out or recover access

The CLI uses the system keychain when available. A headless player can use the private file `~/.config/tagave/credentials`. If a running player already relies on that file, signing in again updates it. Unlock a locked keychain and retry if login asks for access.

`tagave logout` stops the player, clears this machine’s stored sign-ins and asks the servers to revoke them. If a server could not confirm sign-out, or you no longer have that computer, open **Account & security → Trusted devices** in your browser and sign out the terminal by name. [Terminal sign-in and revocation](security.md#terminal-sign-in-tagave-cli)
