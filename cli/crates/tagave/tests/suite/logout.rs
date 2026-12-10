//! Signing out: nothing is left on this machine, whatever the server does.

use std::fs;
use std::sync::atomic::Ordering;

use crate::term::{Home, hold, sign_in, stub};
use crate::*;

const UNCONFIRMED: &str =
    "Server sign-out not confirmed: Settings › Account & security › Trusted devices\n";

async fn served() -> (Fake, String, Home) {
    let fake = Fake::default();
    let server = fake.serve().await;
    let home = Home::new(Some(&server));
    (fake, server, home)
}

fn list(home: &Home) -> String {
    fs::read_to_string(home.paths().servers).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn whatever_the_server_answers() {
    let (fake, server, home) = served().await;
    let creds = home.paths().creds;
    // 401: signed out in Settings already
    for (status, signed_out, wanted) in [
        (None, false, "Signed out\n"),
        (Some(500), false, UNCONFIRMED),
        (None, true, "Signed out\n"),
    ] {
        fake.world().signed_out = false;
        sign_in(home.path(), &[&server]);
        home.run(&["daemon", "--detach"]).await.says("");
        fake.world().sign_out_status = status;
        fake.world().signed_out = signed_out;
        home.run(&["logout"]).await.says(wanted);
        assert!(!creds.exists());
        assert!(!home.daemon_lives());
    }
    assert_eq!(fake.world().sign_outs, 2);
    // and without a server to ask
    sign_in(home.path(), &["http://127.0.0.1:1"]);
    fs::write(home.paths().config, "server = \"http://127.0.0.1:1/\"\n").unwrap();
    home.run(&["logout"]).await.says(UNCONFIRMED);
    assert!(!creds.exists());
    home.run(&["logout"]).await.says("Signed out\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn of_every_server() {
    let (old, new) = (Fake::default(), Fake::default());
    let (first, second) = (old.serve().await, new.serve().await);
    let home = Home::new(None);
    for server in [&first, &second] {
        assert_eq!(home.run(&["login", server]).await.code, 0);
    }
    let (one, two) = (first.trim_end_matches('/'), second.trim_end_matches('/'));
    assert_eq!(list(&home), format!("{one} file\n{two} file\n"));
    // the first server answers last
    old.world().sign_out_status = Some(500);
    home.run(&["logout"]).await.says(UNCONFIRMED);
    assert!(!home.paths().creds.exists());
    assert_eq!((old.world().sign_outs, new.world().sign_outs), (1, 1));
    assert_eq!(list(&home), "");
}

/// `desk` is at the desktop; without it, over ssh, its keychain is out of reach.
#[tokio::test(flavor = "multi_thread")]
async fn of_a_keychain_that_is_out_of_reach() {
    let (fake, server, home) = served().await;
    fs::remove_file(home.paths().creds).unwrap();
    let origin = server.trim_end_matches('/');
    let desk = async |args: &[&str]| {
        let mut desk = command(home.path(), args);
        desk.env("TAGAVE_TEST", "desk");
        finish(desk, "").await
    };
    assert_eq!(desk(&["login", &server]).await.code, 0);
    assert_eq!(list(&home), format!("{origin} keychain\n"));
    home.run(&["logout"]).await.says(UNCONFIRMED);
    assert_eq!(fake.world().sign_outs, 0);

    assert_eq!(home.run(&["login", &server]).await.code, 0);
    assert_eq!(list(&home), format!("{origin} keychain file\n"));
    home.run(&["logout"]).await.says(UNCONFIRMED);
    assert!(!home.paths().creds.exists());
    assert_eq!(fake.world().sign_outs, 1);
    assert_eq!(list(&home), format!("{origin} keychain\n"));
    desk(&["logout"]).await.says("Signed out\n");
    assert_eq!(fake.world().sign_outs, 2);
    assert_eq!(list(&home), "");

    // A desktop session can read and revoke both entries.
    assert_eq!(desk(&["login", &server]).await.code, 0);
    assert_eq!(home.run(&["login", &server]).await.code, 0);
    desk(&["logout"]).await.says("Signed out\n");
    assert_eq!(list(&home), "");
}

/// On a machine without a keychain, with nothing stored.
#[tokio::test(flavor = "multi_thread")]
async fn what_the_list_notes() {
    let home = Home::new(None);
    let servers = home.paths().servers;
    fs::create_dir_all(servers.parent().unwrap()).unwrap();
    for (line, wanted, left) in [
        ("http://nas file\n", "Signed out\n", ""),
        ("http://nas\n", UNCONFIRMED, "http://nas\n"),
        ("http://nas keyc", UNCONFIRMED, "http://nas keyc"),
    ] {
        fs::write(&servers, line).unwrap();
        home.run(&["logout"]).await.says(wanted);
        assert_eq!(list(&home), left);
    }
}

/// And while another one holds the list for good: a login waits, then fails
/// rather than write over the other's change; a logout still signs out.
#[tokio::test(flavor = "multi_thread")]
async fn side_by_side() {
    let fake = Fake::default();
    let home = Home::new(None);
    let mut servers = Vec::new();
    for _ in 0..6 {
        servers.push(fake.serve().await);
    }
    let logins: Vec<_> = servers.iter().map(|server| ["login", server]).collect();
    let logins = futures_util::future::join_all(logins.iter().map(|args| home.run(args)));
    assert!(logins.await.iter().all(|login| login.code == 0));
    assert_eq!(list(&home).lines().count(), 6);

    let lock = fs::File::create(home.paths().servers.with_extension("lock")).unwrap();
    lock.lock().unwrap();
    let login = home.run(&["login", &servers[0]]).await;
    assert_ne!(login.code, 0);
    assert!(
        login.err.contains("another login or logout is changing it"),
        "{login:?}"
    );
    home.run(&["logout"]).await.says("Signed out\n");
    // the list could not be emptied; the next logout does that
    assert_eq!(list(&home).lines().count(), 6);
    drop(lock);
    home.run(&["logout"]).await.says("Signed out\n");
    assert_eq!(list(&home), "");
}

#[tokio::test(flavor = "multi_thread")]
async fn with_a_bad_config_or_list() {
    let (fake, server, home) = served().await;
    let list = home.paths().servers;
    fs::create_dir_all(list.parent().unwrap()).unwrap();
    let config = format!("server = \"{server}\"\ncrossfade = 99\n");
    let half = b"http\n\xff\xfe\nhttps://".to_vec();
    let good = server.clone().into_bytes();
    for (n, config, text) in [(1, config.as_str(), half), (2, "server = [", good)] {
        sign_in(home.path(), &[&server]);
        home.run(&["daemon", "--detach"]).await.says("");
        fs::write(home.paths().config, config).unwrap();
        fs::write(&list, text).unwrap();
        home.run(&["logout"]).await.says("Signed out\n");
        assert!(!home.paths().creds.exists() && !home.daemon_lives());
        assert_eq!(fake.world().sign_outs, n);
        fs::remove_file(home.paths().config).unwrap();
    }
    // not a file at all: there may have been others
    fs::remove_file(&list).unwrap();
    fs::create_dir(&list).unwrap();
    sign_in(home.path(), &[&server]);
    fs::write(home.paths().config, format!("server = \"{server}\"\n")).unwrap();
    home.run(&["logout"]).await.says(UNCONFIRMED);
    assert!(!home.paths().creds.exists());
}

/// Ctrl-C at a keychain prompt must not leave the daemon running.
#[tokio::test(flavor = "multi_thread")]
async fn the_daemon_goes_before_the_keychain_is_asked() {
    let (_fake, _, home) = served().await;
    home.run(&["daemon", "--detach"]).await.says("");
    let mut asks = command(home.path(), &["logout"]);
    let mut asks = asks.env("TAGAVE_TEST", "asks").spawn().unwrap();
    let start = std::time::Instant::now();
    while home.daemon_lives() && start.elapsed().as_secs() < 5 {
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    asks.kill().unwrap();
    asks.wait().unwrap();
    assert!(!home.daemon_lives());
    // and nothing is forgotten
    let mut locked = command(home.path(), &["logout"]);
    locked.env("TAGAVE_TEST", "locked");
    let locked = finish(locked, "").await;
    locked.fails(1, "Keychain locked: unlock it, then tagave logout\n");
    assert!(home.paths().creds.exists());
}

/// A status bar's `tagave now` started it again, with the credentials.
#[tokio::test(flavor = "multi_thread")]
async fn a_daemon_that_came_back_is_stopped_too() {
    let (_fake, _, home) = served().await;
    let told = stub(&home, 2);
    home.run(&["logout"]).await.says("Signed out\n");
    assert_eq!(told.load(Ordering::Acquire), 2);
}

/// Its last play events need the token.
#[tokio::test(flavor = "multi_thread")]
async fn the_daemon_ends_before_the_token_does() {
    let (fake, _, home) = served().await;
    let ended = hold(&home, "alive");
    let out = home.run(&["logout"]);
    let watch = async {
        until(|| ended.load(Ordering::Acquire) || fake.world().sign_outs > 0).await;
        assert!(ended.load(Ordering::Acquire), "signed out too early");
    };
    tokio::join!(out, watch).0.says("Signed out\n");
}
