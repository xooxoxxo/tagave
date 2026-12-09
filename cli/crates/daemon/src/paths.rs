//! Where the daemon keeps its files.

use std::env;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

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
            run_folder(absolute("XDG_RUNTIME_DIR"), user_run(), &home),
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

/// Where the socket and its locks are on Linux: the login session's runtime
/// folder. Cron, or ssh without a session, has no `XDG_RUNTIME_DIR`, but the
/// folder may still be there (a user service runs, or lingering is on): that
/// one is used, so every caller reaches the same daemon. Without any, a
/// folder in the home.
fn run_folder(session: Option<PathBuf>, user_run: Option<PathBuf>, home: &Path) -> PathBuf {
    session
        .or(user_run)
        .unwrap_or_else(|| home.join(".local/state"))
        .join("tagave")
}

/// `/run/user/<uid>`, the runtime folder systemd makes for this user, when
/// it is there and this user's.
fn user_run() -> Option<PathBuf> {
    // SAFETY: no arguments, cannot fail
    let me = unsafe { libc::geteuid() };
    let folder = PathBuf::from(format!("/run/user/{me}"));
    let meta = fs::symlink_metadata(&folder).ok()?;
    (meta.is_dir() && meta.uid() == me).then_some(folder)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn without_a_session_the_user_s_runtime_folder_is_found() {
        let home = Path::new("/home/ada");
        let session = Some(PathBuf::from("/run/user/1000"));
        // a login session, and cron or ssh without one: the same socket
        assert_eq!(
            run_folder(session.clone(), None, home),
            run_folder(None, session.clone(), home)
        );
        assert_eq!(
            run_folder(None, session, home),
            Path::new("/run/user/1000/tagave")
        );
        // no runtime folder at all
        assert_eq!(
            run_folder(None, None, home),
            Path::new("/home/ada/.local/state/tagave")
        );
    }
}
