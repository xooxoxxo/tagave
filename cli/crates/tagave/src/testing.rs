//! Stand-ins for the keychain and the sound, for tests that run the whole
//! program. `TAGAVE_TEST=1` turns them on, `locked` with a locked keychain.

use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use tagave_api::{Creds, CredsError, Secret, Storage};
use tagave_daemon::{DaemonOpts, SilentAudio, paths};

/// No daemon outlives its test run by more than this.
const LIFE: Duration = Duration::from_secs(120);

pub fn on() -> bool {
    env::var_os("TAGAVE_TEST").is_some()
}

fn open() -> Result<(), CredsError> {
    if env::var_os("TAGAVE_TEST").is_some_and(|how| how == "locked") {
        return Err(CredsError::Locked);
    }
    Ok(())
}

pub fn load() -> Result<Creds, CredsError> {
    open()?;
    let Ok(text) = fs::read(paths().creds) else {
        return Ok(Creds::default());
    };
    let saved: Value = serde_json::from_slice(&text).map_err(|_| CredsError::Damaged)?;
    let text = |key: &str| saved[key].as_str().map(String::from);
    Ok(Creds {
        token: text("token").map(Secret::new),
        access: text("id").zip(text("secret").map(Secret::new)),
    })
}

pub fn save(creds: &Creds) -> Result<Storage, CredsError> {
    open()?;
    let access = creds.access.as_ref();
    let saved = json!({ "token": creds.token.as_ref().map(Secret::expose),
        "id": access.map(|(id, _)| id), "secret": access.map(|(_, secret)| secret.expose()) });
    let written = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(paths().creds)
        .and_then(|mut file| file.write_all(saved.to_string().as_bytes()));
    written.map_err(|err| CredsError::File(err.to_string()))?;
    Ok(Storage::File)
}

pub fn delete() -> Result<(), CredsError> {
    open()?;
    let _ = fs::remove_file(paths().creds);
    Ok(())
}

pub fn daemon_opts() -> DaemonOpts {
    std::thread::spawn(|| {
        std::thread::sleep(LIFE);
        std::process::exit(9);
    });
    DaemonOpts {
        audio: Box::new(SilentAudio),
        creds: Arc::new(|_| load()),
        ..DaemonOpts::system()
    }
}
