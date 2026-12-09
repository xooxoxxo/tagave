//! The sign-in, against the fake server's device endpoints.

use std::os::unix::fs::PermissionsExt;

use crate::term::{Home, Screen};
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
