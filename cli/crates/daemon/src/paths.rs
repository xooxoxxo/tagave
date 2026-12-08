//! Where the daemon keeps its files.

use std::env;
use std::path::PathBuf;

/// The daemon's files. Tests point them at a temporary folder.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Paths {
    /// In a folder of its own, which the daemon makes private.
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
    let config = home.join(".config/tagave");
    let absolute = |name| {
        let path = env::var_os(name).map(PathBuf::from);
        path.filter(|path| path.is_absolute())
    };
    let (run, cache, state) = if cfg!(target_os = "macos") {
        (
            home.join("Library/Application Support/tagave"),
            home.join("Library/Caches/tagave"),
            home.join("Library/Application Support/tagave"),
        )
    } else {
        (
            // no runtime folder without a login session (cron, some containers)
            absolute("XDG_RUNTIME_DIR")
                .unwrap_or_else(|| home.join(".local/state"))
                .join("tagave"),
            absolute("XDG_CACHE_HOME")
                .unwrap_or_else(|| home.join(".cache"))
                .join("tagave"),
            home.join(".local/state/tagave"),
        )
    };
    Paths {
        socket: run.join("daemon.sock"),
        config: config.join("config.toml"),
        cache,
        creds: config.join("credentials"),
        servers: state.join("servers"),
        volume: state.join("volume"),
    }
}
