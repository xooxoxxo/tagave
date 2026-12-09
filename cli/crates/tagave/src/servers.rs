//! The addresses this machine signed in to, one on a line, each with where its
//! token is: `https://music.example keychain file`. `logout` goes through
//! them: the config only knows the last one.

use std::fs::{self, DirBuilder, File, OpenOptions, TryLockError};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::Path;
use std::time::{Duration, Instant};

use tagave_api::{Storage, Url};
use tagave_daemon::{Config, paths};

/// How long another `login` or `logout` may hold the list. Then this one
/// fails rather than write over the other's change. On a file system that
/// cannot lock at all, the list is changed without the lock.
const LOCK: Duration = Duration::from_secs(1);
/// How long a login waits for another one to finish replacing a sign-in:
/// that one may be starting the daemon.
const LOGIN: Duration = Duration::from_secs(30);

/// Where a token may be. Neither: not known.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Note {
    pub keychain: bool,
    pub file: bool,
}

impl Note {
    pub const KEYCHAIN: Self = Self {
        keychain: true,
        file: false,
    };
    const FILE: Self = Self {
        keychain: false,
        file: true,
    };

    /// The note once a token may be in this place too.
    pub fn with(before: Option<Self>, storage: Storage) -> Self {
        match (before, storage) {
            (None, Storage::Keychain) => Self::KEYCHAIN,
            (None, Storage::File) => Self::FILE,
            (Some(note), Storage::Keychain) => Self {
                keychain: true,
                ..note
            },
            (Some(note), Storage::File) => Self {
                // there may still be one in the keychain
                file: note != Self::default(),
                ..note
            },
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct List(pub Vec<(Url, Note)>);

impl List {
    pub fn get(&self, server: &Url) -> Option<Note> {
        let found = self.0.iter().find(|(url, _)| url == server);
        found.map(|(_, note)| *note)
    }

    /// `None` takes it off the list.
    pub fn set(&mut self, server: &Url, note: Option<Note>) {
        let at = self.0.iter().position(|(url, _)| url == server);
        match (at, note) {
            (Some(at), Some(note)) => self.0[at].1 = note,
            (None, Some(note)) => self.0.push((server.clone(), note)),
            (_, None) => self.0.retain(|(url, _)| url != server),
        }
    }
}

/// Lines that are no address are left out.
pub fn list() -> io::Result<List> {
    let text = match fs::read(paths().servers) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(List::default()),
        text => text?,
    };
    let entry = |line: &str| {
        let mut words = line.split_whitespace();
        let mut config = Config::default();
        config.set("server", words.next()?).ok()?;
        let mut note = Note::default();
        for word in words {
            note.keychain |= word == "keychain";
            note.file |= word == "file";
        }
        Some((config.server?, note))
    };
    let text = String::from_utf8_lossy(&text);
    Ok(List(text.lines().filter_map(entry).collect()))
}

pub fn change(edit: impl FnOnce(&mut List)) -> io::Result<()> {
    let path = paths().servers;
    folder(&path)?;
    let _lock = lock(&path.with_extension("lock"), LOCK)?;
    let before = list()?;
    let mut servers = before.clone();
    edit(&mut servers);
    if servers == before {
        return Ok(());
    }
    write(&path, &servers)
}

/// Held while a login reads the sign-in it replaces and stores its own, so
/// that two logins replace one after the other and each ends the one it
/// replaced. Not held while the person approves the code.
pub fn hold_login() -> io::Result<Option<File>> {
    let path = paths().servers.with_extension("login");
    folder(&path)?;
    let mut wait = LOGIN;
    #[cfg(debug_assertions)]
    if crate::testing::on()
        && let Some(ms) = std::env::var("TAGAVE_TEST_LOGIN_WAIT_MS").ok()
        && let Ok(ms) = ms.parse()
    {
        wait = Duration::from_millis(ms);
    }
    lock(&path, wait)
}

fn folder(path: &Path) -> io::Result<()> {
    match path.parent() {
        Some(folder) => DirBuilder::new().recursive(true).mode(0o700).create(folder),
        None => Ok(()),
    }
}

/// A lock, held until the file is dropped; `None` where the file system
/// cannot lock.
fn lock(path: &Path, wait: Duration) -> io::Result<Option<File>> {
    let file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(path)?;
    let deadline = Instant::now() + wait;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(Some(file)),
            Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(TryLockError::WouldBlock) => {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "another login or logout is changing it",
                ));
            }
            Err(TryLockError::Error(err)) if cannot_lock(&err) => {
                crate::out::note(format!("{}: cannot be locked here", path.display()));
                return Ok(None);
            }
            Err(TryLockError::Error(err)) => return Err(err),
        }
    }
}

/// Locks are not offered here (NFS without a lock manager, some FUSE file
/// systems), as opposed to failing.
fn cannot_lock(err: &io::Error) -> bool {
    // on Linux EOPNOTSUPP and ENOTSUP are one number: not a match pattern
    let unsupported = [libc::ENOLCK, libc::EOPNOTSUPP, libc::ENOTSUP];
    err.kind() == io::ErrorKind::Unsupported
        || err
            .raw_os_error()
            .is_some_and(|raw| unsupported.contains(&raw))
}

/// A new file that is moved into place, so it is never half a list.
fn write(path: &Path, servers: &List) -> io::Result<()> {
    let mut text = String::new();
    for (server, note) in &servers.0 {
        text += &server.origin().ascii_serialization();
        for (noted, word) in [(note.keychain, " keychain"), (note.file, " file")] {
            if noted {
                text += word;
            }
        }
        text += "\n";
    }
    let new = path.with_extension(std::process::id().to_string());
    let written = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&new)
        .and_then(|mut file| file.write_all(text.as_bytes()))
        .and_then(|()| fs::rename(&new, path));
    written.inspect_err(|_| {
        let _ = fs::remove_file(&new);
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_list_held_by_another_is_not_changed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("servers.lock");
        let held = lock(&path, LOCK).expect("free");
        assert_eq!(
            lock(&path, LOCK).err().map(|err| err.kind()),
            Some(io::ErrorKind::WouldBlock)
        );
        drop(held);
        assert!(lock(&path, LOCK).is_ok());
    }

    /// Some network file systems cannot lock at all: the list is then
    /// changed without the lock, as before.
    #[test]
    fn a_file_system_without_locks_is_told_apart() {
        for raw in [libc::ENOLCK, libc::EOPNOTSUPP, libc::ENOTSUP] {
            assert!(cannot_lock(&io::Error::from_raw_os_error(raw)), "{raw}");
        }
        assert!(cannot_lock(&io::Error::from(io::ErrorKind::Unsupported)));
        for raw in [libc::EACCES, libc::EIO, libc::EWOULDBLOCK] {
            assert!(!cannot_lock(&io::Error::from_raw_os_error(raw)), "{raw}");
        }
    }

    #[test]
    fn a_lock_that_cannot_be_opened_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        assert!(lock(&dir.path().join("no/such/folder.lock"), LOCK).is_err());
    }
}
