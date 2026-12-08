//! This machine's credentials and sound. A debug build with `TAGAVE_TEST` set
//! uses stand-ins (`testing`); a release build has no such switch.

use tagave_api::{Creds, CredsError, Storage, Url};
use tagave_daemon::DaemonOpts;

#[cfg(debug_assertions)]
use crate::testing;

/// This and the two below can wait for the person to unlock the keychain.
pub fn load_creds(server: &Url) -> Result<Creds, CredsError> {
    #[cfg(debug_assertions)]
    if testing::on() {
        return testing::load();
    }
    tagave_api::load_creds(server)
}

pub fn save_creds(server: &Url, creds: &Creds) -> Result<Storage, CredsError> {
    #[cfg(debug_assertions)]
    if testing::on() {
        return testing::save(creds);
    }
    tagave_api::save_creds(server, creds)
}

pub fn delete_creds(server: &Url) -> Result<(), CredsError> {
    #[cfg(debug_assertions)]
    if testing::on() {
        return testing::delete();
    }
    tagave_api::delete_creds(server)
}

pub fn daemon_opts() -> DaemonOpts {
    #[cfg(debug_assertions)]
    if testing::on() {
        return testing::daemon_opts();
    }
    DaemonOpts::system()
}
