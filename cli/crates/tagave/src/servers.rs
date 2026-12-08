//! The addresses this machine signed in to, one on a line. `logout` goes
//! through them: the config only knows the last one.

use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};

use tagave_api::Url;
use tagave_daemon::{Config, paths};

/// Lines that are no address are left out.
pub fn list() -> io::Result<Vec<Url>> {
    let text = match fs::read(paths().servers) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        text => text?,
    };
    let address = |line: &str| {
        let mut config = Config::default();
        config.set("server", line).ok()?;
        config.server
    };
    let text = String::from_utf8_lossy(&text);
    Ok(text.lines().filter_map(address).collect())
}

/// False when it was there already.
pub fn add(server: &Url) -> io::Result<bool> {
    let mut servers = list()?;
    if servers.contains(server) {
        return Ok(false);
    }
    servers.push(server.clone());
    write(&servers)?;
    Ok(true)
}

pub fn forget(server: &Url) -> io::Result<()> {
    let mut servers = list()?;
    if !servers.contains(server) {
        return Ok(());
    }
    servers.retain(|other| other != server);
    write(&servers)
}

/// A new file that is moved into place, so it is never half a list.
fn write(servers: &[Url]) -> io::Result<()> {
    let path = paths().servers;
    if let Some(folder) = path.parent() {
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(folder)?;
    }
    let new = path.with_extension(std::process::id().to_string());
    let text: String = servers
        .iter()
        .map(|server| server.origin().ascii_serialization() + "\n")
        .collect();
    let written = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&new)
        .and_then(|mut file| file.write_all(text.as_bytes()))
        .and_then(|()| fs::rename(&new, &path));
    written.inspect_err(|_| {
        let _ = fs::remove_file(&new);
    })
}
