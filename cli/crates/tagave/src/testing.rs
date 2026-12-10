//! Stand-ins for the keychain and the sound, for tests that run the whole
//! program. `TAGAVE_TEST=1` turns them on, without a keychain; `desk` is with
//! one, `locked` with a locked one, `asks` with one whose prompt stays open.

use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Map, Value, json};
use tagave_api::{Creds, CredsError, Secret, Storage, Url};
use tagave_daemon::{DaemonOpts, SilentAudio, paths};

/// No daemon outlives its test run by more than this.
const LIFE: Duration = Duration::from_secs(120);

pub fn on() -> bool {
    env::var_os("TAGAVE_TEST").is_some()
}

/// With `TAGAVE_TEST_PANIC` the screen panics in the middle of its first frame.
pub fn breaks() {
    if on() && env::var_os("TAGAVE_TEST_PANIC").is_some() {
        panic!("the test asked for it");
    }
}

fn is(how: &str) -> bool {
    env::var_os("TAGAVE_TEST").is_some_and(|set| set == how)
}

pub fn has_keychain() -> bool {
    !is("1")
}

/// Where credentials can be now, as in `tagave-api`: the file comes first.
fn stores() -> Result<Vec<PathBuf>, CredsError> {
    if is("locked") {
        return Err(CredsError::Locked);
    }
    if is("asks") {
        std::thread::sleep(LIFE);
    }
    let file = paths().creds;
    let keychain = has_keychain().then(|| file.with_extension("keychain"));
    Ok([file].into_iter().chain(keychain).collect())
}

/// Every server's credentials by its origin.
fn read(store: &Path) -> Result<Map<String, Value>, CredsError> {
    match fs::read(store) {
        Ok(text) => serde_json::from_slice(&text).map_err(|_| CredsError::Damaged),
        Err(_) => Ok(Map::new()),
    }
}

fn write(store: &Path, all: &Map<String, Value>) -> Result<(), CredsError> {
    if all.is_empty() {
        let _ = fs::remove_file(store);
        return Ok(());
    }
    let new = store.with_extension(std::process::id().to_string());
    let written = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&new)
        .and_then(|mut file| file.write_all(json!(all).to_string().as_bytes()))
        .and_then(|()| fs::rename(&new, store));
    written.map_err(|err| CredsError::File(err.to_string()))
}

pub fn load(server: &Url) -> Result<Creds, CredsError> {
    for store in stores()? {
        if let Some(creds) = load_at(&store, server)? {
            return Ok(creds);
        }
    }
    Ok(Creds::default())
}

fn load_at(store: &Path, server: &Url) -> Result<Option<Creds>, CredsError> {
    let Some(saved) = read(store)?.remove(&server.origin().ascii_serialization()) else {
        return Ok(None);
    };
    let text = |key: &str| saved.get(key)?.as_str().map(String::from);
    Ok(Some(Creds {
        token: text("token").map(Secret::new),
        access: text("id").zip(text("secret").map(Secret::new)),
    }))
}

pub fn load_each(server: &Url) -> tagave_api::StoredCreds {
    let file = paths().creds;
    tagave_api::StoredCreds {
        file: load_at(&file, server),
        keychain: has_keychain()
            .then(|| stores().and_then(|_| load_at(&file.with_extension("keychain"), server))),
    }
}

fn path_for(storage: Storage) -> Result<PathBuf, CredsError> {
    match storage {
        Storage::File => Ok(paths().creds),
        Storage::Keychain => stores()?.get(1).cloned().ok_or(CredsError::NoKeychain),
    }
}

pub fn delete_from(server: &Url, storage: Storage) -> Result<(), CredsError> {
    match path_for(storage) {
        Ok(path) => remove(&path, server),
        Err(CredsError::NoKeychain) => Ok(()),
        Err(err) => Err(err),
    }
}

pub fn save(server: &Url, creds: &Creds) -> Result<Storage, CredsError> {
    let place = if has_keychain() {
        Storage::Keychain
    } else {
        Storage::File
    };
    save_to(server, creds, place)?;
    if place == Storage::Keychain {
        delete_from(server, Storage::File)?;
    }
    Ok(place)
}

pub fn save_to(server: &Url, creds: &Creds, storage: Storage) -> Result<(), CredsError> {
    let path = path_for(storage)?;
    let store = path.as_path();
    let mut all = read(store)?;
    let access = creds.access.as_ref();
    let saved = json!({ "token": creds.token.as_ref().map(Secret::expose),
        "id": access.map(|(id, _)| id), "secret": access.map(|(_, secret)| secret.expose()) });
    all.insert(server.origin().ascii_serialization(), saved);
    write(store, &all)
}

pub fn delete(server: &Url) -> Result<(), CredsError> {
    stores()?.iter().try_for_each(|store| remove(store, server))
}

fn remove(store: &Path, server: &Url) -> Result<(), CredsError> {
    let mut all = read(store)?;
    match all.remove(&server.origin().ascii_serialization()) {
        Some(_) => write(store, &all),
        None => Ok(()),
    }
}

pub fn daemon_opts() -> DaemonOpts {
    std::thread::spawn(|| {
        std::thread::sleep(LIFE);
        std::process::exit(9);
    });
    DaemonOpts {
        audio: Box::new(SilentAudio),
        creds: Arc::new(load),
        ..DaemonOpts::system()
    }
}
