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
    assert_eq!(stored["token"], fake::TOKEN);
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
