//! Where a server's token and Access token are kept: the keychain (macOS
//! Keychain, Secret Service on Linux), or a private file for a player without keychain access.

use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::{env, fmt};

use reqwest::Url;
use serde::{Deserialize, Serialize};

#[cfg(test)]
mod tests;

const SERVICE: &str = "tagave-cli";
const FILE: &str = ".config/tagave/credentials";

/// A value that is never shown: `Debug` hides it and there is no `Display`.
#[derive(Clone, PartialEq, Eq)]
pub struct Secret(String);

impl Secret {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    /// A one-way identifier for comparing terminal sessions over the local socket.
    pub fn session_fingerprint(&self) -> [u8; 32] {
        use sha2::{Digest, Sha256};
        Sha256::digest(self.0.as_bytes()).into()
    }

    /// The value itself, to send or store.
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(…)")
    }
}

/// The credentials for one server.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Creds {
    /// This terminal's session.
    pub token: Option<Secret>,
    /// A Cloudflare Access service token: its client id and secret.
    pub access: Option<(String, Secret)>,
}

/// Where [`save_creds`] put them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Storage {
    Keychain,
    /// The private `~/.config/tagave/credentials` file.
    File,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CredsError {
    NoKeychain,
    /// The keychain is locked, or it or the person refused.
    Locked,
    /// The stored entry cannot be read; sign in again.
    Damaged,
    /// The server address has no origin.
    BadServer,
    /// The credentials file, and what went wrong.
    File(String),
}

impl fmt::Display for CredsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoKeychain => f.write_str("No keychain is available here"),
            Self::Locked => {
                f.write_str("The keychain is locked or refused access; unlock it and try again")
            }
            Self::Damaged => f.write_str("The stored credentials are damaged; sign in again"),
            Self::BadServer => f.write_str("Not a server address"),
            Self::File(detail) => write!(f, "~/{FILE}: {detail}"),
        }
    }
}

impl std::error::Error for CredsError {}

/// The credentials for a server; empty when there are none.
///
/// This and the two below can wait for the person to unlock the keychain: in
/// async code, call them through `spawn_blocking`.
pub fn load_creds(server: &Url) -> Result<Creds, CredsError> {
    system()?.load(server)
}

/// Replaces the credentials for a server. The file is used only when there is
/// no keychain, never because one is locked. After an error the new ones are
/// not saved.
pub fn save_creds(server: &Url, c: &Creds) -> Result<Storage, CredsError> {
    system()?.save(server, c)
}

/// Removes the credentials for a server from the keychain and the file. When
/// the keychain refuses, the file's are still removed.
///
/// Where no keychain is reachable (ssh into a Linux desktop), an entry saved
/// there earlier stays behind. Once its session is signed out the server
/// refuses it, and the next save or delete with the keychain replaces it.
pub fn delete_creds(server: &Url) -> Result<(), CredsError> {
    system()?.delete(server)
}

/// The two stores may hold different sessions after a login over SSH.
pub struct StoredCreds {
    pub file: Result<Option<Creds>, CredsError>,
    /// None when the keychain service is unavailable in this session.
    pub keychain: Option<Result<Option<Creds>, CredsError>>,
}

pub fn load_creds_each(server: &Url) -> Result<StoredCreds, CredsError> {
    Ok(system()?.load_each(server))
}

pub fn save_creds_to(server: &Url, c: &Creds, storage: Storage) -> Result<(), CredsError> {
    system()?.save_to(server, c, storage)
}

pub fn delete_creds_from(server: &Url, storage: Storage) -> Result<(), CredsError> {
    system()?.delete_from(server, storage)
}

fn system() -> Result<Store<'static>, CredsError> {
    let home = env::home_dir().filter(|home| home.is_absolute());
    let home = home.ok_or_else(|| CredsError::File("no home folder".into()))?;
    Ok(Store {
        vault: &Keychain,
        file: home.join(FILE),
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum VaultError {
    /// No keychain service runs here.
    NoBackend,
    Locked,
    Damaged,
}

impl From<VaultError> for CredsError {
    fn from(err: VaultError) -> Self {
        match err {
            VaultError::Damaged => Self::Damaged,
            // callers handle NoBackend before they convert
            VaultError::Locked | VaultError::NoBackend => Self::Locked,
        }
    }
}

/// A keychain: one value per server origin.
trait Vault {
    fn get(&self, account: &str) -> Result<Option<String>, VaultError>;
    fn set(&self, account: &str, value: &str) -> Result<(), VaultError>;
    fn delete(&self, account: &str) -> Result<(), VaultError>;
}

struct Keychain;

impl Keychain {
    fn entry(account: &str) -> Result<keyring::Entry, VaultError> {
        if let Err(err) = keyring::Entry::store_status() {
            return Err(start_fault(err));
        }
        keyring::Entry::new(SERVICE, account).map_err(|err| call_fault(&err))
    }
}

impl Vault for Keychain {
    fn get(&self, account: &str) -> Result<Option<String>, VaultError> {
        match Self::entry(account)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(err) => Err(call_fault(&err)),
        }
    }

    fn set(&self, account: &str, value: &str) -> Result<(), VaultError> {
        Self::entry(account)?
            .set_password(value)
            .map_err(|err| call_fault(&err))
    }

    fn delete(&self, account: &str) -> Result<(), VaultError> {
        match Self::entry(account)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(call_fault(&err)),
        }
    }
}

/// Why keyring could not connect to a store. On Linux that is a platform
/// failure: no D-Bus, or no Secret Service on it.
fn start_fault(err: &keyring::Error) -> VaultError {
    match err {
        keyring::Error::PlatformFailure(_) => VaultError::NoBackend,
        err => call_fault(err),
    }
}

/// Why a call to a store that is there failed. A platform failure is a refusal
/// here: macOS reports a cancelled prompt that way.
fn call_fault(err: &keyring::Error) -> VaultError {
    match err {
        keyring::Error::NoStorageAccess(_) | keyring::Error::PlatformFailure(_) => {
            VaultError::Locked
        }
        _ => VaultError::Damaged,
    }
}

/// [`Creds`] as stored: JSON in the keychain, a TOML table in the file.
#[derive(Serialize, Deserialize)]
struct Saved {
    #[serde(skip_serializing_if = "Option::is_none")]
    token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    access_client_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    access_client_secret: Option<String>,
}

impl From<&Creds> for Saved {
    fn from(c: &Creds) -> Self {
        Self {
            token: c.token.as_ref().map(|token| token.0.clone()),
            access_client_id: c.access.as_ref().map(|(id, _)| id.clone()),
            access_client_secret: c.access.as_ref().map(|(_, secret)| secret.0.clone()),
        }
    }
}

impl From<Saved> for Creds {
    fn from(s: Saved) -> Self {
        Self {
            token: s.token.map(Secret),
            access: s.access_client_id.zip(s.access_client_secret.map(Secret)),
        }
    }
}

struct Store<'a> {
    vault: &'a dyn Vault,
    file: PathBuf,
}

impl Store<'_> {
    /// The file first: a login for a headless player writes here. A later
    /// keychain login clears the file entry once the new credentials are safe.
    fn load(&self, server: &Url) -> Result<Creds, CredsError> {
        let account = account(server)?;
        let saved: Saved = if let Some(entry) = self.read()?.remove(&account) {
            entry.try_into().map_err(|_| CredsError::Damaged)?
        } else {
            match self.vault.get(&account) {
                Ok(Some(value)) => serde_json::from_str(&value).map_err(|_| CredsError::Damaged)?,
                Ok(None) | Err(VaultError::NoBackend) => return Ok(Creds::default()),
                Err(err) => return Err(err.into()),
            }
        };
        Ok(saved.into())
    }

    fn load_each(&self, server: &Url) -> StoredCreds {
        let file = account(server).and_then(|a| {
            self.read()?
                .remove(&a)
                .map(|v| {
                    v.try_into::<Saved>()
                        .map(Creds::from)
                        .map_err(|_| CredsError::Damaged)
                })
                .transpose()
        });
        let keychain = match account(server) {
            Err(err) => Some(Err(err)),
            Ok(a) => match self.vault.get(&a) {
                Err(VaultError::NoBackend) => None,
                Err(err) => Some(Err(err.into())),
                Ok(value) => Some(
                    value
                        .map(|v| {
                            serde_json::from_str::<Saved>(&v)
                                .map(Creds::from)
                                .map_err(|_| CredsError::Damaged)
                        })
                        .transpose(),
                ),
            },
        };
        StoredCreds { file, keychain }
    }

    fn save_to(&self, server: &Url, c: &Creds, storage: Storage) -> Result<(), CredsError> {
        let account = account(server)?;
        let saved = Saved::from(c);
        match storage {
            Storage::File => self.save_to_file(account, saved).map(|_| ()),
            Storage::Keychain => {
                let value = serde_json::to_string(&saved).map_err(|_| CredsError::Damaged)?;
                self.vault.set(&account, &value).map_err(|err| match err {
                    VaultError::NoBackend => CredsError::NoKeychain,
                    err => err.into(),
                })
            }
        }
    }

    fn delete_from(&self, server: &Url, storage: Storage) -> Result<(), CredsError> {
        let account = account(server)?;
        match storage {
            Storage::File => self.forget(&account),
            Storage::Keychain => match self.vault.delete(&account) {
                Ok(()) | Err(VaultError::NoBackend) => Ok(()),
                Err(err) => Err(err.into()),
            },
        }
    }

    fn save(&self, server: &Url, c: &Creds) -> Result<Storage, CredsError> {
        let account = account(server)?;
        self.read()?;
        let previous = match self.vault.get(&account) {
            Ok(value) => value,
            Err(VaultError::NoBackend) => return self.save_to_file(account, Saved::from(c)),
            Err(err) => return Err(err.into()),
        };
        match self.save_to(server, c, Storage::Keychain) {
            Err(CredsError::NoKeychain) => return self.save_to_file(account, Saved::from(c)),
            other => other?,
        }
        if let Err(err) = self.forget(&account) {
            // The file is still authoritative. Undo the keychain write as well.
            match previous {
                Some(value) => self.vault.set(&account, &value),
                None => self.vault.delete(&account),
            }
            .map_err(CredsError::from)?;
            return Err(err);
        }
        Ok(Storage::Keychain)
    }

    fn save_to_file(&self, account: String, saved: Saved) -> Result<Storage, CredsError> {
        let entry = toml::Value::try_from(saved).map_err(|_| CredsError::Damaged)?;
        self.change(|entries| {
            entries.insert(account, entry);
        })?;
        Ok(Storage::File)
    }

    fn delete(&self, server: &Url) -> Result<(), CredsError> {
        let account = account(server)?;
        let keychain = self.vault.delete(&account);
        self.forget(&account)?;
        match keychain {
            Ok(()) | Err(VaultError::NoBackend) => Ok(()),
            Err(err) => Err(err.into()),
        }
    }

    /// Takes one server out of the file. Writes nothing when it is not there.
    fn forget(&self, account: &str) -> Result<(), CredsError> {
        let unfinished = match fs::symlink_metadata(self.unfinished()) {
            Err(err) => err.kind() != io::ErrorKind::NotFound,
            Ok(_) => true,
        };
        if !unfinished && !self.read()?.contains_key(account) {
            return Ok(());
        }
        self.change(|entries| {
            entries.remove(account);
        })
    }

    /// Reads, changes and replaces the file while no other process does. The
    /// lock is a file of its own, because the credentials file is replaced.
    fn change(&self, edit: impl FnOnce(&mut toml::Table)) -> Result<(), CredsError> {
        let folder = self.file.parent().unwrap_or(Path::new("/"));
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(folder)
            .map_err(file_error)?;
        let lock = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(self.file.with_extension("lock"))
            .map_err(file_error)?;
        // held until `lock` is dropped
        lock.lock().map_err(file_error)?;

        // left by a crash, with a token in it: nobody else is writing now
        remove(&self.unfinished())?;
        let mut entries = self.read()?;
        edit(&mut entries);
        if entries.is_empty() {
            remove(&self.file)
        } else {
            self.write(&entries)
        }
    }

    /// The new file, until it is moved into place.
    fn unfinished(&self) -> PathBuf {
        self.file.with_file_name(".credentials.new")
    }

    /// Every server in the file; none when there is no file.
    fn read(&self) -> Result<toml::Table, CredsError> {
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&self.file);
        let mut text = String::new();
        match file {
            Ok(mut file) => file.read_to_string(&mut text).map_err(file_error)?,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(toml::Table::new()),
            Err(err) => return Err(file_error(err)),
        };
        // the parser's message quotes the line
        text.parse()
            .map_err(|_| CredsError::File("is not valid TOML".into()))
    }

    /// Writes a new private file and moves it into place. Under the lock.
    fn write(&self, entries: &toml::Table) -> Result<(), CredsError> {
        let new = self.unfinished();
        // create_new: fails on anything that is there, a symlink included
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&new)
            .map_err(file_error)?;
        file.write_all(entries.to_string().as_bytes())
            .and_then(|()| file.sync_all())
            .and_then(|()| fs::rename(&new, &self.file))
            .map_err(|err| {
                let _ = fs::remove_file(&new);
                file_error(err)
            })
    }
}

/// Fine when there is none.
fn remove(path: &Path) -> Result<(), CredsError> {
    match fs::remove_file(path) {
        Err(err) if err.kind() != io::ErrorKind::NotFound => Err(file_error(err)),
        _ => Ok(()),
    }
}

fn file_error(err: io::Error) -> CredsError {
    CredsError::File(match err.raw_os_error() {
        Some(libc::ELOOP) => "it or its lock file is a symlink".into(),
        _ => err.to_string(),
    })
}

/// The server's origin, `https://music.example`.
fn account(server: &Url) -> Result<String, CredsError> {
    let origin = server.origin();
    if origin.is_tuple() {
        Ok(origin.ascii_serialization())
    } else {
        Err(CredsError::BadServer)
    }
}
