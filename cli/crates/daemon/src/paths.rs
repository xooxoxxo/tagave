//! Where the daemon keeps its files.

use std::env;
use std::fs;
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
    layout(&home, cache, cfg!(target_os = "macos"), &host())
}

/// This machine's folder name: a short hash of `/etc/machine-id`, else of
/// the host name. Short, so the socket's path stays within its limit.
pub fn host() -> String {
    let id = fs::read_to_string("/etc/machine-id").ok();
    let mut name = [0u8; 256];
    // SAFETY: the buffer is as long as said
    let named = unsafe { libc::gethostname(name.as_mut_ptr().cast(), name.len()) } == 0;
    let name = named.then(|| {
        let end = name.iter().position(|&b| b == 0).unwrap_or(name.len());
        String::from_utf8_lossy(&name[..end]).into_owned()
    });
    host_folder(id, name)
}

fn host_folder(machine_id: Option<String>, host_name: Option<String>) -> String {
    let id = machine_id.map(|id| id.trim().to_owned());
    let id = id.filter(|id| !id.is_empty()).or(host_name);
    short_hash(id.unwrap_or_default().as_bytes())
}

/// FNV-1a, 32 bits: the same in every build, unlike the standard hasher.
fn short_hash(bytes: &[u8]) -> String {
    let hash = bytes.iter().fold(0x811c_9dc5_u32, |hash, &byte| {
        (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193)
    });
    format!("{hash:08x}")
}

/// The most bytes a socket's path may have (`sun_path`, without its NUL).
const SOCKET_MAX: usize = if cfg!(target_os = "macos") { 103 } else { 107 };

/// One line that names a socket path the system cannot take; `None` when it
/// fits.
pub fn socket_too_long(path: &Path) -> Option<String> {
    let length = path.as_os_str().len();
    (length > SOCKET_MAX).then(|| {
        format!(
            "{}: too long for the player's socket ({length} bytes, at most {SOCKET_MAX}): \
             use a home folder with a shorter path",
            path.display()
        )
    })
}

/// The socket and its locks (`daemon.lock`, `daemon.alive`) are in a folder
/// of this machine's (see [`host`]) in the one kept across restarts, never in
/// a login session's runtime folder (`XDG_RUNTIME_DIR`, `/run/user/<uid>`):
/// a daemon started by cron or over ssh before the user logs in, and a client
/// in that session, must find the same socket and take the same lock. One
/// daemon per person per machine: a home folder shared by machines (NFS) has
/// one folder for each. On macOS, where homes are not shared, it is the
/// state folder itself.
fn layout(home: &Path, xdg_cache: Option<PathBuf>, macos: bool, host: &str) -> Paths {
    let config = home.join(".config/tagave");
    let (cache, state, run) = if macos {
        let state = home.join("Library/Application Support/tagave");
        (home.join("Library/Caches/tagave"), state.clone(), state)
    } else {
        let state = home.join(".local/state/tagave");
        let cache = xdg_cache.unwrap_or_else(|| home.join(".cache"));
        (cache.join("tagave"), state.clone(), state.join(host))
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

#[cfg(test)]
mod tests {
    use super::*;

    /// One daemon per person per machine: cron, ssh and a login session on
    /// one machine find one socket and take one lock, whatever the session's
    /// runtime folder is; another machine with the same home folder (NFS)
    /// has its own.
    #[test]
    fn one_daemon_per_person_per_machine() {
        let home = Path::new("/home/ada");
        let here = layout(home, None, false, "1a2b3c4d");
        assert_eq!(
            here.socket,
            Path::new("/home/ada/.local/state/tagave/1a2b3c4d/daemon.sock")
        );
        assert_eq!(
            here.servers,
            Path::new("/home/ada/.local/state/tagave/servers")
        );
        let there = layout(home, None, false, "99887766");
        assert_ne!(here.socket.parent(), there.socket.parent());
        assert_eq!(here.servers, there.servers);
        // macOS homes are not shared between machines
        let mac = layout(home, None, true, "1a2b3c4d");
        assert_eq!(
            mac.socket,
            Path::new("/home/ada/Library/Application Support/tagave/daemon.sock")
        );
    }

    /// Eight hex characters, the same in every build and on every machine
    /// for the same name.
    #[test]
    fn a_machine_s_folder_name_is_short_and_stable() {
        assert_eq!(short_hash(b""), "811c9dc5");
        assert_eq!(short_hash(b"a"), "e40c292c");
        assert_eq!(
            host_folder(Some("4c4c4544004b4a10\n".into()), Some("desk".into())),
            short_hash(b"4c4c4544004b4a10")
        );
        assert_eq!(
            host_folder(Some(" \n".into()), Some("desk".into())),
            short_hash(b"desk")
        );
        assert_eq!(host_folder(None, None), short_hash(b""));
    }

    /// A socket's path has room for 107 bytes on Linux, 103 on macOS.
    #[test]
    fn a_socket_path_that_is_too_long_is_named() {
        let fits = Path::new("/home/ada/.local/state/tagave/1a2b3c4d/daemon.sock");
        assert_eq!(socket_too_long(fits), None);
        let long = PathBuf::from(format!("/home/{}/daemon.sock", "a".repeat(100)));
        let said = socket_too_long(&long).unwrap();
        assert!(
            said.starts_with(&format!("{}: too long", long.display())),
            "{said}"
        );
        assert!(!said.contains('\n'));
    }
}
