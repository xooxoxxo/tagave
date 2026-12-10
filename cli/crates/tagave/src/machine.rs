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
        return testing::load(server);
    }
    tagave_api::load_creds(server)
}

pub fn save_creds(server: &Url, creds: &Creds) -> Result<Storage, CredsError> {
    #[cfg(debug_assertions)]
    if testing::on() {
        return testing::save(server, creds);
    }
    tagave_api::save_creds(server, creds)
}

pub fn delete_creds(server: &Url) -> Result<(), CredsError> {
    #[cfg(debug_assertions)]
    if testing::on() {
        return testing::delete(server);
    }
    tagave_api::delete_creds(server)
}

pub fn load_each(server: &Url) -> Result<tagave_api::StoredCreds, CredsError> {
    #[cfg(debug_assertions)]
    if testing::on() {
        return Ok(testing::load_each(server));
    }
    tagave_api::load_creds_each(server)
}

pub fn save_to(server: &Url, creds: &Creds, storage: Storage) -> Result<(), CredsError> {
    #[cfg(debug_assertions)]
    if testing::on() {
        return testing::save_to(server, creds, storage);
    }
    tagave_api::save_creds_to(server, creds, storage)
}

pub fn delete_from(server: &Url, storage: Storage) -> Result<(), CredsError> {
    #[cfg(debug_assertions)]
    if testing::on() {
        return testing::delete_from(server, storage);
    }
    tagave_api::delete_creds_from(server, storage)
}

/// False over ssh into a Linux desktop, for one: what is in its keychain
/// cannot be seen or deleted then.
pub fn has_keychain() -> bool {
    #[cfg(debug_assertions)]
    if testing::on() {
        return testing::has_keychain();
    }
    keyring::Entry::store_status().is_ok()
}

pub fn daemon_opts() -> DaemonOpts {
    #[cfg(debug_assertions)]
    if testing::on() {
        return testing::daemon_opts();
    }
    DaemonOpts::system()
}
