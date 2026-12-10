use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::os::unix::fs::{PermissionsExt, symlink};

use super::*;

/// A keychain in memory, with a fault to answer every call with.
#[derive(Default)]
struct Fake {
    entries: RefCell<HashMap<String, String>>,
    fault: Cell<Option<VaultError>>,
    /// Only writes get it: a keychain that reads, then refuses to write
    /// (the person cancels its prompt).
    set_fault: Cell<Option<VaultError>>,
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
        self.set_fault.get().map_or(Ok(()), Err)?;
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
    place.store().delete(&home()).unwrap();
    assert!(!place.file().parent().unwrap().exists());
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
    // written whole: only the lock is left beside it
    let names = fs::read_dir(place.file().parent().unwrap()).unwrap();
    let mut names: Vec<_> = names.map(|entry| entry.unwrap().file_name()).collect();
    names.sort();
    assert_eq!(names, ["credentials", "credentials.lock"]);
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

fn other() -> Creds {
    Creds {
        token: Some(Secret::new("newer.sig")),
        access: None,
    }
}

/// The file is only written while no keychain is reachable, so its entry is
/// the newer one.
#[test]
fn the_file_wins_over_the_keychain() {
    let place = Place::new(None);
    place.store().save(&home(), &both()).unwrap();
    place.vault.fault.set(Some(VaultError::NoBackend));
    place.store().save(&home(), &other()).unwrap();
    for fault in [None, Some(VaultError::Locked), Some(VaultError::NoBackend)] {
        place.vault.fault.set(fault);
        assert_eq!(place.store().load(&home()), Ok(other()), "{fault:?}");
    }
    place.vault.fault.set(None);
    assert_eq!(place.store().save(&home(), &both()), Ok(Storage::Keychain));
    assert_eq!(place.store().load(&home()), Ok(both()));
}

#[test]
fn a_locked_keychain_keeps_the_file_on_save_and_signing_out_empties_it() {
    let place = Place::new(Some(VaultError::NoBackend));
    place.store().save(&home(), &both()).unwrap();
    place.vault.fault.set(Some(VaultError::Locked));
    assert_eq!(
        place.store().save(&home(), &other()),
        Err(CredsError::Locked)
    );
    assert_eq!(place.store().load(&home()), Ok(both()));
    assert_eq!(place.store().delete(&home()), Err(CredsError::Locked));
    assert!(!place.file().exists());
}

/// The old file entry would win on the next load, so it goes first.
#[test]
fn a_save_that_cannot_clear_the_file_changes_nothing() {
    let place = Place::new(Some(VaultError::NoBackend));
    place.store().save(&home(), &both()).unwrap();
    place.vault.fault.set(None);
    let folder = place.file().parent().unwrap().to_path_buf();
    let mode = |mode| fs::set_permissions(&folder, fs::Permissions::from_mode(mode)).unwrap();
    mode(0o500);
    let saved = place.store().save(&home(), &other());
    mode(0o700);
    assert!(matches!(saved, Err(CredsError::File(_))), "{saved:?}");
    assert!(place.vault.entries.borrow().is_empty());
    assert_eq!(place.store().load(&home()), Ok(both()));
}

/// A file with only another server's entry, and the keychain back.
fn with_another_entry() -> Place {
    let place = Place::new(Some(VaultError::NoBackend));
    let nas = url("http://nas.local:8080");
    place.store().save(&nas, &both()).unwrap();
    place.vault.fault.set(None);
    place
}

#[test]
fn a_read_only_folder_without_this_server_does_not_stop_a_keychain_save() {
    let place = with_another_entry();
    let folder = place.file().parent().unwrap().to_path_buf();
    let mode = |mode| fs::set_permissions(&folder, fs::Permissions::from_mode(mode)).unwrap();
    mode(0o500);
    let saved = place.store().save(&home(), &both());
    mode(0o700);
    assert_eq!(saved, Ok(Storage::Keychain));
}

#[test]
fn a_locked_keychain_does_not_rewrite_another_server_s_file() {
    use std::os::unix::fs::MetadataExt;
    let place = with_another_entry();
    place.vault.fault.set(Some(VaultError::Locked));
    // a write replaces the file
    let before = place.file().metadata().unwrap().ino();
    assert_eq!(
        place.store().save(&home(), &both()),
        Err(CredsError::Locked)
    );
    assert_eq!(place.store().delete(&home()), Err(CredsError::Locked));
    assert_eq!(place.file().metadata().unwrap().ino(), before);
}

#[test]
fn writers_at_once_keep_each_others_entries() {
    let place = Place::new(None);
    let server = |i: usize| url(&format!("https://music{i}.example"));
    std::thread::scope(|scope| {
        for writer in 0..8 {
            let file = place.file();
            scope.spawn(move || {
                let vault = Fake {
                    fault: Cell::new(Some(VaultError::NoBackend)),
                    ..Fake::default()
                };
                let store = Store {
                    vault: &vault,
                    file,
                };
                for i in 0..5 {
                    store.save(&server(writer * 5 + i), &both()).unwrap();
                }
            });
        }
    });
    let kept = (0..40)
        .filter(|i| place.store().load(&server(*i)) == Ok(both()))
        .count();
    assert_eq!(kept, 40);
}

#[test]
fn the_lock_file_is_private_and_no_symlink() {
    let place = Place::new(Some(VaultError::NoBackend));
    let lock = place.file().with_file_name("credentials.lock");
    place.store().save(&home(), &both()).unwrap();
    let mode = lock
        .metadata()
        .map(|lock| lock.permissions().mode() & 0o777);
    assert_eq!(mode.ok(), Some(0o600));

    fs::remove_file(&lock).unwrap();
    let target = place.dir.path().join("target");
    symlink(&target, &lock).unwrap();
    assert!(matches!(
        place.store().save(&home(), &other()),
        Err(CredsError::File(_))
    ));
    assert!(!target.exists());
    assert_eq!(place.store().load(&home()), Ok(both()));
}

/// A crash before the rename leaves the new file behind, with a token in it.
#[test]
fn a_file_left_by_a_crash_is_removed() {
    let left = |place: &Place| {
        let left = place.file().with_file_name(".credentials.new");
        fs::create_dir_all(left.parent().unwrap()).unwrap();
        fs::write(&left, "token").unwrap();
        left
    };
    let place = Place::new(Some(VaultError::NoBackend));
    let file = left(&place);
    place.store().save(&home(), &both()).unwrap();
    assert!(!file.exists(), "after a save to the file");
    assert_eq!(place.store().load(&home()), Ok(both()));

    for fault in [None, Some(VaultError::NoBackend)] {
        let place = Place::new(fault);
        let file = left(&place);
        place.store().delete(&home()).unwrap();
        assert!(!file.exists(), "after a delete");
    }
    let place = Place::new(None);
    let file = left(&place);
    place.store().save(&home(), &both()).unwrap();
    assert!(!file.exists(), "after a save to the keychain");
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

/// A sign-in in the file, and a keychain that answers but refuses the write
/// of the new one: the file's stays, so it can still be used and ended.
#[test]
fn a_keychain_that_refuses_the_new_sign_in_leaves_the_file_s() {
    let place = Place::new(Some(VaultError::NoBackend));
    place.store().save(&home(), &both()).unwrap();
    place.vault.fault.set(None);
    place.vault.set_fault.set(Some(VaultError::Locked));
    assert_eq!(
        place.store().save(&home(), &other()),
        Err(CredsError::Locked)
    );
    assert_eq!(place.store().load(&home()), Ok(both()));
    assert!(place.vault.entries.borrow().is_empty());
}

/// One store is written, the other left as it is.
#[test]
fn a_sign_in_can_go_to_one_store() {
    let place = Place::new(None);
    place
        .store()
        .save_to(&home(), &both(), Storage::Keychain)
        .unwrap();
    place
        .store()
        .save_to(&home(), &other(), Storage::File)
        .unwrap();
    let each = place.store().load_each(&home());
    assert_eq!(each.keychain, Some(Ok(Some(both()))));
    assert_eq!(each.file, Ok(Some(other())));
    // the file's is the one used
    assert_eq!(place.store().load(&home()), Ok(other()));
    place.store().delete_from(&home(), Storage::File).unwrap();
    let each = place.store().load_each(&home());
    assert_eq!(
        (each.keychain, each.file),
        (Some(Ok(Some(both()))), Ok(None))
    );
    assert!(!place.file().exists());
    place
        .store()
        .delete_from(&home(), Storage::Keychain)
        .unwrap();
    assert!(place.vault.entries.borrow().is_empty());
    // nothing there: fine
    place.store().delete_from(&home(), Storage::File).unwrap();
    place
        .store()
        .delete_from(&home(), Storage::Keychain)
        .unwrap();
}

/// Without a keychain, nothing goes to it and nothing is read from it; a
/// locked one is an error for the keychain alone.
#[test]
fn each_store_is_read_on_its_own() {
    let place = Place::new(Some(VaultError::NoBackend));
    assert_eq!(
        place.store().save_to(&home(), &both(), Storage::Keychain),
        Err(CredsError::NoKeychain)
    );
    place
        .store()
        .save_to(&home(), &other(), Storage::File)
        .unwrap();
    let each = place.store().load_each(&home());
    assert_eq!((each.keychain, each.file), (None, Ok(Some(other()))));
    assert_eq!(
        place.store().delete_from(&home(), Storage::Keychain),
        Ok(())
    );
    place.vault.fault.set(Some(VaultError::Locked));
    let each = place.store().load_each(&home());
    assert_eq!(
        (each.keychain, each.file),
        (Some(Err(CredsError::Locked)), Ok(Some(other())))
    );
    assert_eq!(
        place.store().delete_from(&home(), Storage::Keychain),
        Err(CredsError::Locked)
    );
}
