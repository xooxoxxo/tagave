use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::os::unix::fs::{PermissionsExt, symlink};

use super::*;

/// A keychain in memory, with a fault to answer every call with.
#[derive(Default)]
struct Fake {
    entries: RefCell<HashMap<String, String>>,
    fault: Cell<Option<VaultError>>,
}

impl Fake {
    fn up(&self) -> Result<(), VaultError> {
        self.fault.get().map_or(Ok(()), Err)
    }
}

impl Vault for Fake {
    fn get(&self, account: &str) -> Result<Option<String>, VaultError> {
        self.up()?;
        Ok(self.entries.borrow().get(account).cloned())
    }
    fn set(&self, account: &str, value: &str) -> Result<(), VaultError> {
        self.up()?;
        self.entries
            .borrow_mut()
            .insert(account.into(), value.into());
        Ok(())
    }
    fn delete(&self, account: &str) -> Result<(), VaultError> {
        self.up()?;
        self.entries.borrow_mut().remove(account);
        Ok(())
    }
}

struct Place {
    vault: Fake,
    dir: tempfile::TempDir,
}

impl Place {
    fn new(fault: Option<VaultError>) -> Self {
        let vault = Fake {
            fault: Cell::new(fault),
            ..Fake::default()
        };
        Self {
            vault,
            dir: tempfile::tempdir().unwrap(),
        }
    }
    fn file(&self) -> PathBuf {
        self.dir.path().join("config/tagave/credentials")
    }
    fn store(&self) -> Store<'_> {
        Store {
            vault: &self.vault,
            file: self.file(),
        }
    }
}

fn url(s: &str) -> Url {
    s.parse().unwrap()
}

fn home() -> Url {
    url("https://music.example/login")
}

fn both() -> Creds {
    Creds {
        token: Some(Secret::new("tok.sig+/=")),
        access: Some(("id.access".into(), Secret::new("access-secret"))),
    }
}

#[test]
fn the_keychain_holds_the_token_and_the_access_secret() {
    let place = Place::new(None);
    assert_eq!(place.store().load(&home()), Ok(Creds::default()));
    assert_eq!(place.store().save(&home(), &both()), Ok(Storage::Keychain));
    assert_eq!(
        place.store().load(&url("https://music.example")),
        Ok(both())
    );
    assert!(
        place
            .vault
            .entries
            .borrow()
            .contains_key("https://music.example")
    );
    assert!(!place.file().exists());
    place.store().delete(&home()).unwrap();
    assert_eq!(place.store().load(&home()), Ok(Creds::default()));
}

#[test]
fn without_a_keychain_a_private_file_holds_both() {
    let place = Place::new(Some(VaultError::NoBackend));
    assert_eq!(place.store().save(&home(), &both()), Ok(Storage::File));
    assert_eq!(place.store().load(&home()), Ok(both()));
    let mode = |path: &Path| path.metadata().unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&place.file()), 0o600);
    assert_eq!(mode(place.file().parent().unwrap()), 0o700);
    // written whole: nothing else is left beside it
    assert_eq!(
        fs::read_dir(place.file().parent().unwrap())
            .unwrap()
            .count(),
        1
    );
    place.store().delete(&home()).unwrap();
    assert!(!place.file().exists());
}

#[test]
fn a_locked_keychain_is_an_error_and_writes_no_file() {
    let place = Place::new(Some(VaultError::Locked));
    let token = Creds {
        access: None,
        ..both()
    };
    let access = Creds {
        token: None,
        ..both()
    };
    for creds in [token, access, both()] {
        assert_eq!(place.store().save(&home(), &creds), Err(CredsError::Locked));
        assert!(!place.file().exists());
    }
    assert_eq!(place.store().load(&home()), Err(CredsError::Locked));
    assert_eq!(place.store().delete(&home()), Err(CredsError::Locked));
}

#[test]
fn a_locked_keychain_hides_the_file_but_signing_out_empties_it() {
    let place = Place::new(Some(VaultError::NoBackend));
    place.store().save(&home(), &both()).unwrap();
    place.vault.fault.set(Some(VaultError::Locked));
    assert_eq!(place.store().load(&home()), Err(CredsError::Locked));
    assert_eq!(place.store().delete(&home()), Err(CredsError::Locked));
    assert!(!place.file().exists());
}

#[test]
fn one_server_s_entry_leaves_the_others() {
    let place = Place::new(Some(VaultError::NoBackend));
    let other = url("http://nas.local:8080");
    place.store().save(&other, &both()).unwrap();
    let mut text = fs::read_to_string(place.file()).unwrap();
    text.push_str("later = \"kept\"\n");
    fs::write(place.file(), text).unwrap();
    let token = Creds {
        access: None,
        ..both()
    };
    place.store().save(&home(), &token).unwrap();
    assert_eq!(place.store().load(&other), Ok(both()));
    assert_eq!(place.store().load(&home()), Ok(token));
    place.store().delete(&home()).unwrap();
    assert_eq!(place.store().load(&other), Ok(both()));
    assert!(
        fs::read_to_string(place.file())
            .unwrap()
            .contains("later = \"kept\"")
    );
}

#[test]
fn a_keychain_that_comes_back_takes_over_from_the_file() {
    let place = Place::new(Some(VaultError::NoBackend));
    place.store().save(&home(), &both()).unwrap();
    place.vault.fault.set(None);
    assert_eq!(place.store().load(&home()), Ok(both()));
    assert_eq!(place.store().save(&home(), &both()), Ok(Storage::Keychain));
    assert!(!place.file().exists());
}

#[test]
fn rewriting_a_file_others_could_read_makes_it_private() {
    let place = Place::new(Some(VaultError::NoBackend));
    place.store().save(&home(), &both()).unwrap();
    fs::set_permissions(place.file(), fs::Permissions::from_mode(0o644)).unwrap();
    place.store().save(&home(), &both()).unwrap();
    assert_eq!(
        place.file().metadata().unwrap().permissions().mode() & 0o777,
        0o600
    );
}

#[test]
fn a_symlink_is_not_followed() {
    let place = Place::new(Some(VaultError::NoBackend));
    let target = place.dir.path().join("target");
    let content = "[\"https://music.example\"]\ntoken = \"planted\"\n";
    fs::write(&target, content).unwrap();
    fs::create_dir_all(place.file().parent().unwrap()).unwrap();
    symlink(&target, place.file()).unwrap();
    assert!(matches!(
        place.store().load(&home()),
        Err(CredsError::File(_))
    ));
    assert!(matches!(
        place.store().save(&home(), &both()),
        Err(CredsError::File(_))
    ));
    assert_eq!(fs::read_to_string(&target).unwrap(), content);
}

#[test]
fn a_damaged_file_is_kept_and_not_quoted() {
    let place = Place::new(Some(VaultError::NoBackend));
    fs::create_dir_all(place.file().parent().unwrap()).unwrap();
    fs::write(place.file(), "token = \"hidden-value").unwrap();
    for err in [
        place.store().load(&home()).unwrap_err(),
        place.store().save(&home(), &both()).unwrap_err(),
    ] {
        assert!(matches!(err, CredsError::File(_)));
        assert!(!format!("{err:?} {err}").contains("hidden-value"));
    }
    assert_eq!(
        fs::read_to_string(place.file()).unwrap(),
        "token = \"hidden-value"
    );
}

#[test]
fn an_address_without_an_origin_is_refused() {
    let place = Place::new(None);
    assert_eq!(
        place.store().save(&url("file:///x"), &both()),
        Err(CredsError::BadServer)
    );
}

#[test]
fn only_a_store_that_cannot_start_means_no_keychain() {
    let fault = || Box::new(std::io::Error::other("x"));
    let started = |e| start_fault(&e);
    assert_eq!(
        started(keyring::Error::PlatformFailure(fault())),
        VaultError::NoBackend
    );
    assert_eq!(
        started(keyring::Error::NoStorageAccess(fault())),
        VaultError::Locked
    );
    // the service is there: refused, dismissed or failing is never a reason for the file
    assert_eq!(
        call_fault(&keyring::Error::NoStorageAccess(fault())),
        VaultError::Locked
    );
    assert_eq!(
        call_fault(&keyring::Error::PlatformFailure(fault())),
        VaultError::Locked
    );
    assert_eq!(
        call_fault(&keyring::Error::BadEncoding(vec![1])),
        VaultError::Damaged
    );
}

#[test]
fn a_secret_is_not_shown() {
    let shown = format!("{:?}", both());
    assert!(
        shown.contains("id.access")
            && !shown.contains("tok.sig")
            && !shown.contains("access-secret")
    );
}
