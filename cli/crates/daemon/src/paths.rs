//! Where the daemon keeps its files.

use std::env;
use std::path::{Path, PathBuf};

/// The daemon's files. Tests point them at a temporary folder.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Paths {
    /// In the folder kept across restarts (see `layout`), which the daemon
    /// makes private.
    pub socket: PathBuf,
    pub config: PathBuf,
    /// A folder.
    pub cache: PathBuf,
    /// Where `tagave-api` keeps the credentials on a machine without a
    /// keychain. The daemon itself does not open it.
    pub creds: PathBuf,
    /// The addresses this machine signed in to. `tagave` keeps the list, in a
    /// folder that a restart does not empty.
    pub servers: PathBuf,
    /// The player's volume, kept across restarts in the same folder.
    pub volume: PathBuf,
}

/// The paths of this person on this machine.
pub fn paths() -> Paths {
    let home = env::home_dir().unwrap_or_else(|| "/".into());
    let cache = env::var_os("XDG_CACHE_HOME").map(PathBuf::from);
    let cache = cache.filter(|path| path.is_absolute());
    layout(&home, cache, cfg!(target_os = "macos"))
}

/// The socket and its locks (`daemon.lock`, `daemon.alive`) are in the
/// folder the daemon keeps across restarts, never in a login session's
/// runtime folder (`XDG_RUNTIME_DIR`, `/run/user/<uid>`): a daemon started by
/// cron or over ssh before the user logs in, and a client in that session,
/// must find the same socket and take the same lock. The runtime folder
/// comes and goes with the session, and with it a socket there.
fn layout(home: &Path, xdg_cache: Option<PathBuf>, macos: bool) -> Paths {
    let config = home.join(".config/tagave");
    let (cache, state) = if macos {
        (
            home.join("Library/Caches/tagave"),
            home.join("Library/Application Support/tagave"),
        )
    } else {
        (
            xdg_cache
                .unwrap_or_else(|| home.join(".cache"))
                .join("tagave"),
            home.join(".local/state/tagave"),
        )
    };
    Paths {
        socket: state.join("daemon.sock"),
        config: config.join("config.toml"),
        cache,
        creds: config.join("credentials"),
        servers: state.join("servers"),
        volume: state.join("volume"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A daemon started by cron before the login session, and a client in
    /// that session: one socket and one lock, whatever the session's
    /// runtime folder is.
    #[test]
    fn cron_and_a_login_session_find_the_same_daemon() {
        let home = Path::new("/home/ada");
        let linux = layout(home, None, false);
        assert_eq!(
            linux.socket,
            Path::new("/home/ada/.local/state/tagave/daemon.sock")
        );
        // beside what the daemon keeps across restarts
        assert_eq!(linux.socket.parent(), linux.servers.parent());
        let mac = layout(home, None, true);
        assert_eq!(
            mac.socket,
            Path::new("/home/ada/Library/Application Support/tagave/daemon.sock")
        );
        assert_eq!(mac.socket.parent(), mac.servers.parent());
    }
}
