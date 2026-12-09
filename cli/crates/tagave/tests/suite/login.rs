//! The sign-in, against the fake server's device endpoints.

use std::os::unix::fs::PermissionsExt;

use std::io::{BufRead, BufReader, Read};
use std::process::Stdio;

use crate::term::{Home, Screen, command, finish};
use crate::*;

const CODE: &str = "Code     WDJB-MJHT\nOpen     https://music.example/device\n";

#[tokio::test(flavor = "multi_thread")]
async fn a_new_terminal() {
    let fake = Fake::default();
    let server = fake.serve().await;
    fake.world().polls = vec!["authorization_pending"];
    let home = Home::new(None);
    home.run(&["config", "set", "name", "Desk"]).await.says("");
    home.run(&["login", &server]).await.says(&format!(
        "{CODE}Signed in as ada@example.com · this terminal is \"Desk\"\n\
         Credentials: ~/.config/tagave/credentials\n"
    ));
    assert_eq!(
        fake.world().codes[0],
        json!({ "client_id": "tagave-cli", "client_name": "Desk" })
    );
    let creds = home.paths().creds;
    let stored: Value = serde_json::from_slice(&std::fs::read(&creds).unwrap()).unwrap();
    assert_eq!(stored[server.trim_end_matches('/')]["token"], fake::TOKEN);
    assert_eq!(
        creds.metadata().unwrap().permissions().mode() & 0o777,
        0o600
    );
    // the daemon that was signed out before
    home.run(&["config", "get", "server"])
        .await
        .says(&format!("{server}\n"));
    home.run(&["devices"])
        .await
        .says("   1  Desk  this terminal\n");
    // again, to the saved server
    let again = home.run(&["login"]).await;
    assert!(again.out.starts_with(CODE), "{again:?}");
}

/// The server lists each sign-in, and each one works until it is signed out.
#[tokio::test(flavor = "multi_thread")]
async fn a_new_sign_in_ends_the_old_one() {
    let fake = Fake::default();
    let server = fake.serve().await;
    let home = Home::new(Some(&server));
    let ended = || {
        let calls = &fake.world().calls;
        let ended = |path: &str| path.ends_with("/me/terminals/current");
        calls.iter().filter(|(path, _)| ended(path)).count()
    };
    let old = json!({ server.trim_end_matches('/'): { "token": "old.sig" } });
    std::fs::write(home.paths().creds, old.to_string()).unwrap();
    assert_eq!(home.run(&["login"]).await.code, 0);
    assert_eq!(ended(), 1);
    assert_eq!(fake.world().sign_outs, 0, "with the old token");
    // the same token again is the one in use
    assert_eq!(home.run(&["login"]).await.code, 0);
    assert_eq!(ended(), 1);
}

/// The old sign-in may still work: the person is told where to end it.
#[tokio::test(flavor = "multi_thread")]
async fn an_old_sign_in_the_server_did_not_end_is_named() {
    let fake = Fake::default();
    let server = fake.serve().await;
    let home = Home::new(Some(&server));
    let old = json!({ server.trim_end_matches('/'): { "token": "old.sig" } });
    std::fs::write(home.paths().creds, old.to_string()).unwrap();
    fake.world().earlier_token = Some("old.sig");
    fake.world().sign_out_status = Some(500);
    let run = home.run(&["login"]).await;
    assert_eq!(run.code, 0, "{run:?}");
    assert!(
        run.out.ends_with(
            "Earlier sign-in: server sign-out not confirmed: \
             Settings › Account & security › Trusted devices\n"
        ),
        "{run:?}"
    );
}

/// `tagave login | head -n 2`: the pipe is closed once the code is read.
/// The old sign-in is ended before anything more is written.
#[tokio::test(flavor = "multi_thread")]
async fn the_old_sign_in_ends_before_more_is_written() {
    let fake = Fake::default();
    let server = fake.serve().await;
    fake.world().polls = vec!["authorization_pending"];
    let home = Home::new(Some(&server));
    let old = json!({ server.trim_end_matches('/'): { "token": "old.sig" } });
    std::fs::write(home.paths().creds, old.to_string()).unwrap();
    let mut login = command(home.path(), &["login"]);
    login.stdout(Stdio::piped()).stderr(Stdio::null());
    let mut login = login.spawn().unwrap();
    let mut out = BufReader::new(login.stdout.take().unwrap());
    for _ in 0..2 {
        out.read_line(&mut String::new()).unwrap();
    }
    drop(out);
    let ended = tokio::task::spawn_blocking(move || login.wait().unwrap());
    ended.await.unwrap();
    assert_eq!(fake.world().ended, ["Bearer old.sig"]);
}

/// Another terminal signed in while this one waited for approval: the
/// sign-in replaced, and ended, is the one stored when this one is kept.
#[tokio::test(flavor = "multi_thread")]
async fn the_sign_in_replaced_is_the_one_stored_at_the_end() {
    let fake = Fake::default();
    let server = fake.serve().await;
    fake.world().polls = vec!["authorization_pending", "authorization_pending"];
    let home = Home::new(Some(&server));
    let creds = |token: &str| json!({ server.trim_end_matches('/'): { "token": token } });
    std::fs::write(home.paths().creds, creds("old.sig").to_string()).unwrap();
    let mut login = command(home.path(), &["login"]);
    login.stdout(Stdio::piped()).stderr(Stdio::null());
    let mut login = login.spawn().unwrap();
    let mut out = BufReader::new(login.stdout.take().unwrap());
    for _ in 0..2 {
        out.read_line(&mut String::new()).unwrap();
    }
    // the other terminal: it ended old.sig itself
    std::fs::write(home.paths().creds, creds("mid.sig").to_string()).unwrap();
    let mut rest = String::new();
    out.read_to_string(&mut rest).unwrap();
    let ended = tokio::task::spawn_blocking(move || login.wait().unwrap());
    assert!(ended.await.unwrap().success(), "{rest}");
    assert_eq!(fake.world().ended, ["Bearer mid.sig"]);
}

/// After a sign-in with the keychain and one without it, both hold a
/// token, and only the file's can be read: the keychain's is replaced
/// without being ended, and the person is told.
#[tokio::test(flavor = "multi_thread")]
async fn a_keychain_sign_in_that_cannot_be_ended_is_named() {
    let fake = Fake::default();
    let server = fake.serve().await;
    let home = Home::new(Some(&server));
    let origin = server.trim_end_matches('/');
    let creds = |token: &str| json!({ origin: { "token": token } }).to_string();
    std::fs::write(home.paths().creds, creds("file.sig")).unwrap();
    std::fs::write(
        home.paths().creds.with_extension("keychain"),
        creds("key.sig"),
    )
    .unwrap();
    let servers = home.paths().servers;
    std::fs::create_dir_all(servers.parent().unwrap()).unwrap();
    std::fs::write(&servers, format!("{origin} keychain file\n")).unwrap();
    let mut desk = command(home.path(), &["login"]);
    desk.env("TAGAVE_TEST", "desk");
    let run = finish(desk, "").await;
    assert_eq!(run.code, 0, "{run:?}");
    assert!(
        run.out.ends_with(
            "Earlier sign-in: server sign-out not confirmed: \
             Settings › Account & security › Trusted devices\n"
        ),
        "{run:?}"
    );
    assert_eq!(fake.world().ended, ["Bearer file.sig"]);
}

/// The player runs, perhaps started over ssh without the keychain, and
/// its sign-in is in the file. Saving to the keychain would take it from
/// the file, where nothing could put it back: the login stops before the
/// code, and the player keeps the sign-in it has.
#[tokio::test(flavor = "multi_thread")]
async fn a_login_that_could_take_the_player_s_sign_in_stops_first() {
    let fake = Fake::default();
    let server = fake.serve().await;
    fake.world().earlier_token = Some("old.sig");
    let home = Home::new(Some(&server));
    let origin = server.trim_end_matches('/');
    let old = json!({ origin: { "token": "old.sig" } }).to_string();
    std::fs::write(home.paths().creds, &old).unwrap();
    // without a keychain
    home.run(&["config", "get", "name"]).await.says("Desk\n");
    let mut desk = command(home.path(), &["login"]);
    desk.env("TAGAVE_TEST", "desk");
    let run = finish(desk, "").await;
    assert_eq!(run.code, 1, "{run:?}");
    assert_eq!(run.out, "", "{run:?}");
    assert!(run.err.contains("tagave quit"), "{run:?}");
    assert!(fake.world().codes.is_empty() && fake.world().ended.is_empty());
    // where it was, and the player still uses it
    assert_eq!(std::fs::read_to_string(home.paths().creds).unwrap(), old);
    assert!(!home.paths().creds.with_extension("keychain").exists());
    assert_eq!(home.run(&["now"]).await.code, 0);
}

/// No player answered, and the one the login starts fails. The sign-in
/// from before was in the file; the keychain save took it from there, and
/// it can only go back to the keychain: the note says so, and so does the
/// login.
#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_put_back_elsewhere_is_said_and_noted() {
    let fake = Fake::default();
    let server = fake.serve().await;
    let home = Home::new(Some(&server));
    let origin = server.trim_end_matches('/');
    std::fs::write(
        home.paths().creds,
        json!({ origin: { "token": "old.sig" } }).to_string(),
    )
    .unwrap();
    // the player cannot start: its folder is a symlink
    let folder = home.socket().parent().unwrap().to_owned();
    let elsewhere = home.path().join("elsewhere");
    std::fs::create_dir(&elsewhere).unwrap();
    std::fs::create_dir_all(folder.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(elsewhere, folder).unwrap();
    let servers = home.paths().servers;
    std::fs::write(&servers, format!("{origin} file\n")).unwrap();
    let mut desk = command(home.path(), &["login"]);
    desk.env("TAGAVE_TEST", "desk");
    let run = finish(desk, "").await;
    assert_eq!(run.code, 1, "{run:?}");
    assert!(
        run.err
            .contains("Earlier sign-in: now in the keychain, not in ~/.config/tagave/credentials")
            && run.err.contains("tagave quit, then tagave login"),
        "{run:?}"
    );
    assert_eq!(fake.world().ended, [format!("Bearer {}", fake::TOKEN)]);
    let keychain = home.paths().creds.with_extension("keychain");
    let stored: Value = serde_json::from_slice(&std::fs::read(&keychain).unwrap()).unwrap();
    assert_eq!(stored[origin]["token"], "old.sig");
    assert!(!home.paths().creds.exists());
    assert_eq!(
        std::fs::read_to_string(&servers).unwrap(),
        format!("{origin} keychain\n")
    );
}

/// A player that cannot be reached for another reason than not running: said
/// before the code is shown.
#[tokio::test(flavor = "multi_thread")]
async fn a_player_that_cannot_be_reached_stops_the_login_first() {
    let fake = Fake::default();
    let server = fake.serve().await;
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("h".repeat(110));
    let config = home.join(".config/tagave/config.toml");
    std::fs::create_dir_all(config.parent().unwrap()).unwrap();
    std::fs::write(&config, format!("server = \"{server}\"\nname = \"Desk\"\n")).unwrap();
    let run = finish(command(&home, &["login"]), "").await;
    assert_eq!(run.code, 1, "{run:?}");
    assert!(
        run.err.contains("too long for the player's socket"),
        "{run:?}"
    );
    assert!(fake.world().codes.is_empty(), "{run:?}");
}

/// A player that cannot read the keychain the new sign-in went to: the
/// login is undone, the new sign-in ended, and the one from before goes
/// back to the keychain it came from.
#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_the_daemon_cannot_read_is_undone() {
    let fake = Fake::default();
    let server = fake.serve().await;
    let home = Home::new(Some(&server));
    std::fs::remove_file(home.paths().creds).unwrap();
    let origin = server.trim_end_matches('/');
    let keychain = home.paths().creds.with_extension("keychain");
    let old = json!({ origin: { "token": "old.sig" } }).to_string();
    std::fs::write(&keychain, &old).unwrap();
    let servers = home.paths().servers;
    std::fs::create_dir_all(servers.parent().unwrap()).unwrap();
    std::fs::write(&servers, format!("{origin} keychain\n")).unwrap();
    // without a keychain
    home.run(&["config", "get", "name"]).await.says("Desk\n");
    let mut desk = command(home.path(), &["login"]);
    desk.env("TAGAVE_TEST", "desk");
    let run = finish(desk, "").await;
    assert_eq!(run.code, 1, "{run:?}");
    assert!(
        run.err.contains("The player cannot use this sign-in"),
        "{run:?}"
    );
    assert!(!run.out.contains("Signed in"), "{run:?}");
    // the new one is ended, the old one is not
    assert_eq!(fake.world().ended, [format!("Bearer {}", fake::TOKEN)]);
    let stored: Value = serde_json::from_slice(&std::fs::read(&keychain).unwrap()).unwrap();
    assert_eq!(stored[origin]["token"], "old.sig");
    assert!(!home.paths().creds.exists());
    assert_eq!(
        std::fs::read_to_string(&servers).unwrap(),
        format!("{origin} keychain\n")
    );
}

/// Another login is storing its sign-in: this one waits for it, after the
/// code was approved, and only then reads and replaces.
#[tokio::test(flavor = "multi_thread")]
async fn a_login_waits_while_another_stores_its_sign_in() {
    let fake = Fake::default();
    let server = fake.serve().await;
    let home = Home::new(Some(&server));
    let origin = server.trim_end_matches('/');
    let creds = |token: &str| json!({ origin: { "token": token } }).to_string();
    std::fs::write(home.paths().creds, creds("old.sig")).unwrap();
    let lock = home.paths().servers.with_extension("login");
    std::fs::create_dir_all(lock.parent().unwrap()).unwrap();
    let held = std::fs::File::create(&lock).unwrap();
    held.lock().unwrap();
    let login = tokio::spawn(finish(command(home.path(), &["login"]), ""));
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(
        !fake.world().codes.is_empty(),
        "the code is shown meanwhile"
    );
    assert!(fake.world().ended.is_empty() && !login.is_finished());
    // the other one stores its own, and lets go
    std::fs::write(home.paths().creds, creds("mid.sig")).unwrap();
    drop(held);
    let run = login.await.unwrap();
    assert_eq!(run.code, 0, "{run:?}");
    assert_eq!(fake.world().ended, ["Bearer mid.sig"]);
}

/// The other login does not let go in time: this one's sign-in is ended,
/// and it says so.
#[tokio::test(flavor = "multi_thread")]
async fn a_login_that_cannot_wait_longer_says_its_sign_in_is_ended() {
    let fake = Fake::default();
    let server = fake.serve().await;
    let home = Home::new(Some(&server));
    let lock = home.paths().servers.with_extension("login");
    std::fs::create_dir_all(lock.parent().unwrap()).unwrap();
    let held = std::fs::File::create(&lock).unwrap();
    held.lock().unwrap();
    let mut login = command(home.path(), &["login"]);
    login.env("TAGAVE_TEST_LOGIN_WAIT_MS", "200");
    let run = finish(login, "").await;
    assert_eq!(run.code, 1, "{run:?}");
    assert!(
        run.err.contains("another tagave login") && run.err.contains("this sign-in is ended"),
        "{run:?}"
    );
    assert_eq!(fake.world().ended, [format!("Bearer {}", fake::TOKEN)]);
    drop(held);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_access_secret_is_typed() {
    const SECRET: &str = "s3cret-Value";
    let fake = Fake::default();
    let server = fake.serve().await;
    let sent = || fake.world().access.take();
    let wanted = Some(("id.access".to_string(), SECRET.to_string()));
    let args = ["login", &server, "--access-client-id", "id.access"];

    let home = Home::new(None);
    let asked = command(home.path(), &args);
    let text = tokio::task::spawn_blocking(move || {
        let mut screen = Screen::new(asked);
        screen.shows("Access client secret › ");
        screen.press("s3cret-Valux\x7fe\r");
        screen.shows("Signed in as ada@example.com");
        let text = screen.shows("credentials");
        assert_eq!(term::ends(&mut screen.child).code(), Some(0));
        text
    });
    let text = text.await.unwrap();
    assert!(!text.contains("s3c"), "{text}");
    assert!(text.contains('▀') && text.contains("waiting…"), "{text}");
    assert_eq!(sent(), wanted);
    // kept for the next sign-in
    assert_eq!(home.run(&["login"]).await.code, 0);
    assert_eq!(sent(), wanted);

    // from a pipe
    let home = Home::new(None);
    let out = finish(command(home.path(), &args), "s3cret-Value\n").await;
    assert!(out.code == 0 && !(out.out + &out.err).contains(SECRET));
    assert_eq!(sent(), wanted);
    home.run(&args)
        .await
        .fails(1, "Access client secret: missing\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn no_sign_in() {
    let fake = Fake::default();
    let server = fake.serve().await;
    let home = Home::new(None);
    fake.world().polls = vec!["access_denied"];
    let denied = home.run(&["login", &server]).await;
    assert_eq!(
        (denied.code, &*denied.out, &*denied.err),
        (1, CODE, "Sign-in denied\n")
    );
    fake.world().redirects = true;
    let moved = "The server redirects: use its https address\n";
    home.run(&["login", &server]).await.fails(1, moved);
    home.run(&["login"])
        .await
        .fails(1, "Server address: missing\n");
    let bad = "server: an http or https address without a user or password\n";
    home.run(&["login", "http://ada:pw@nas/"])
        .await
        .fails(1, bad);
    home.run(&["login", "ftp://nas/"]).await.fails(1, bad);
    assert!(!home.paths().creds.exists() && !home.daemon_lives());
}

/// The daemon refuses a folder that is a symlink.
#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_that_cannot_be_used_is_undone() {
    let fake = Fake::default();
    let server = fake.serve().await;
    let home = Home::new(None);
    let folder = home.socket().parent().unwrap().to_owned();
    let elsewhere = home.path().join("elsewhere");
    std::fs::create_dir_all(folder.parent().unwrap()).unwrap();
    std::fs::create_dir(&elsewhere).unwrap();
    std::os::unix::fs::symlink(elsewhere, folder).unwrap();
    let creds = home.paths().creds;

    let failed = home.run(&["login", &server]).await;
    assert!(
        failed.code == 1 && failed.err.contains("symlink"),
        "{failed:?}"
    );
    assert!(!creds.exists());
    assert_eq!(fake.world().sign_outs, 1);
    // the sign-in that was there stays
    let old = json!({ server.trim_end_matches('/'): { "token": "old.sig" } });
    std::fs::write(&creds, old.to_string()).unwrap();
    assert_eq!(home.run(&["login", &server]).await.code, 1);
    assert_eq!(fake.world().sign_outs, 2);
    assert!(std::fs::read_to_string(&creds).unwrap().contains("old.sig"));
}

#[tokio::test(flavor = "multi_thread")]
async fn without_the_person_s_name() {
    let fake = Fake::default();
    let server = fake.serve().await;
    fake.world().nameless = true;
    let home = Home::new(None);
    home.run(&["config", "set", "name", "Desk"]).await.says("");
    home.run(&["login", &server]).await.says(&format!(
        "{CODE}Signed in · this terminal is \"Desk\"\n\
         Credentials: ~/.config/tagave/credentials\n"
    ));
}

/// As behind a proxy that keeps the `Authorization` header to itself.
#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_the_server_does_not_take() {
    let fake = Fake::default();
    let server = fake.serve().await;
    let home = Home::new(None);
    fake.world().signed_out = true;
    let failed = home.run(&["login", &server]).await;
    assert_eq!((failed.code, &*failed.err), (1, "Not signed in\n"));
    assert_eq!(failed.out, CODE);
    assert!(!home.paths().creds.exists() && !home.paths().servers.exists());
    home.run(&["config", "get", "server"]).await.says("");
}
