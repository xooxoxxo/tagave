//! `daemon`, `quit` and `service`.

use std::path::PathBuf;

use tagave::client::{self, Client};
use tagave::machine;
use tagave::out::{self, Failure};
use tagave::service::{self, Manager};
use tagave_daemon::DaemonError;

pub fn daemon(detach: bool) -> Result<(), Failure> {
    if detach {
        return client::detach();
    }
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(|err| Failure::new(err.to_string()))?;
    let ended = rt.block_on(tagave_daemon::run(machine::daemon_opts()));
    // a keychain prompt that is still open does not hold it up
    rt.shutdown_background();
    match ended {
        Err(DaemonError::AlreadyRunning) if service::by_launchd() => Ok(()),
        ended => Ok(ended?),
    }
}

/// Fine when it is not running.
pub fn quit() -> Result<(), Failure> {
    Client::running()?.map_or(Ok(()), Client::quit)
}

fn home() -> Result<PathBuf, Failure> {
    let home = std::env::home_dir().filter(|home| home.is_absolute());
    home.ok_or_else(|| Failure::new("No home folder"))
}

pub fn install(dry_run: bool) -> Result<(), Failure> {
    let exe = service::exe().map_err(|err| Failure::new(err.to_string()))?;
    let manager = Manager::system();
    if dry_run {
        out::line(manager.text(&exe).trim_end());
        return Ok(());
    }
    service::install(&manager, &home()?, &exe, &mut service::run).map_err(Failure::new)
}

pub fn remove() -> Result<(), Failure> {
    service::remove(&Manager::system(), &home()?, &mut service::run).map_err(Failure::new)
}
