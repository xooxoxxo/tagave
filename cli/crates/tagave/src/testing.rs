//! Stand-ins for the keychain and the sound, for tests that run the whole
//! program. `TAGAVE_TEST=1` turns them on, `locked` with a locked keychain,
//! `asks` with one whose prompt stays open, `away` where the keychain with the
//! credentials cannot be reached.

use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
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

fn is(how: &str) -> bool {
    env::var_os("TAGAVE_TEST").is_some_and(|set| set == how)
}

pub fn has_keychain() -> bool {
    !is("away")
}

/// Every server's credentials by its origin.
fn read() -> Result<Map<String, Value>, CredsError> {
    if is("locked") {
        return Err(CredsError::Locked);
    }
    if is("asks") {
        std::thread::sleep(LIFE);
    }
    match fs::read(paths().creds) {
        Ok(text) if !is("away") => serde_json::from_slice(&text).map_err(|_| CredsError::Damaged),
        _ => Ok(Map::new()),
    }
}

fn write(all: &Map<String, Value>) -> Result<(), CredsError> {
    let file = paths().creds;
    if all.is_empty() {
        let _ = fs::remove_file(file);
        return Ok(());
    }
    let written = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(file)
        .and_then(|mut file| file.write_all(json!(all).to_string().as_bytes()));
    written.map_err(|err| CredsError::File(err.to_string()))
}

pub fn load(server: &Url) -> Result<Creds, CredsError> {
    let all = read()?;
    let saved = all.get(&server.origin().ascii_serialization());
    let text = |key: &str| saved?.get(key)?.as_str().map(String::from);
    Ok(Creds {
        token: text("token").map(Secret::new),
        access: text("id").zip(text("secret").map(Secret::new)),
    })
}

pub fn save(server: &Url, creds: &Creds) -> Result<Storage, CredsError> {
    let mut all = read()?;
    let access = creds.access.as_ref();
    let saved = json!({ "token": creds.token.as_ref().map(Secret::expose),
        "id": access.map(|(id, _)| id), "secret": access.map(|(_, secret)| secret.expose()) });
    all.insert(server.origin().ascii_serialization(), saved);
    write(&all)?;
    Ok(Storage::File)
}

pub fn delete(server: &Url) -> Result<(), CredsError> {
    let mut all = read()?;
    match all.remove(&server.origin().ascii_serialization()) {
        Some(_) => write(&all),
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
