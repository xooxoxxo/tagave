//! Taking the socket, clients, and signing out.

use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;
use tagave_daemon::{DaemonError, MAX_LINE, run};
use tokio::io::AsyncWriteExt;

use crate::fake::Fake;
use crate::rig::{Client, Rig, item, opts, paths, track, until};

fn mode(path: &Path) -> u32 {
    fs::symlink_metadata(path).unwrap().permissions().mode() & 0o7777
}

#[tokio::test(flavor = "multi_thread")]
async fn a_second_daemon_exits_with_3() {
    let rig = Rig::new(vec![]).await;
    let second = run(opts(rig.dir.path(), &rig.token)).await;
    assert_eq!(second, Err(DaemonError::AlreadyRunning));
    assert_eq!(second.unwrap_err().exit_code(), 3);
    // also when someone removed the lock file
    fs::remove_file(rig.socket().with_extension("lock")).unwrap();
    let third = run(opts(rig.dir.path(), &rig.token)).await;
    assert_eq!(third, Err(DaemonError::AlreadyRunning));
    rig.ok("status", json!({})).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn of_daemons_that_start_together_one_wins() {
    for _ in 0..5 {
        let dir = tempfile::tempdir().unwrap();
        let socket = paths(dir.path()).socket;
        stale_socket(&socket);
        let token = Arc::new(Mutex::new(None));
        let start = || tokio::spawn(run(opts(dir.path(), &token)));
        let daemons: Vec<_> = (0..8).map(|_| start()).collect();
        until(|| daemons.iter().filter(|daemon| daemon.is_finished()).count() == 7).await;
        // the one left has a socket that works
        until(|| std::os::unix::net::UnixStream::connect(&socket).is_ok()).await;
        Client::connect(&socket)
            .await
            .call("quit", json!({}))
            .await
            .unwrap();
        let mut won = 0;
        for daemon in daemons {
            match daemon.await.unwrap() {
                Ok(()) => won += 1,
                err => assert_eq!(err, Err(DaemonError::AlreadyRunning)),
            }
        }
        assert_eq!(won, 1);
        assert!(!socket.exists(), "it cleans up");
    }
}

/// As a killed daemon leaves it.
fn stale_socket(path: &Path) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    drop(std::os::unix::net::UnixListener::bind(path).unwrap());
    assert!(path.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stale_socket_is_replaced_and_the_new_one_is_private() {
    let dir = tempfile::tempdir().unwrap();
    let socket = paths(dir.path()).socket;
    stale_socket(&socket);
    let folder = socket.parent().unwrap();
    fs::set_permissions(folder, fs::Permissions::from_mode(0o755)).unwrap();
    let daemon = tokio::spawn(run(opts(dir.path(), &Arc::default())));
    until(|| std::os::unix::net::UnixStream::connect(&socket).is_ok()).await;
    assert_eq!((mode(folder), mode(&socket)), (0o700, 0o600));
    Client::connect(&socket)
        .await
        .call("quit", json!({}))
        .await
        .unwrap();
    assert_eq!(daemon.await.unwrap(), Ok(()));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_that_is_a_symlink_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir(dir.path().join("elsewhere")).unwrap();
    symlink(dir.path().join("elsewhere"), dir.path().join("run")).unwrap();
    let refused = run(opts(dir.path(), &Arc::default())).await;
    assert!(
        matches!(&refused, Err(DaemonError::Socket(why)) if why.contains("symlink")),
        "{refused:?}"
    );
    assert_eq!(
        fs::read_dir(dir.path().join("elsewhere")).unwrap().count(),
        0
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn bad_lines_get_an_answer() {
    let rig = Rig::new(vec![]).await;
    let mut client = rig.client().await;
    for (line, id, code) in [
        ("nonsense", 0, "bad_args"),
        ("[1]", 0, "bad_args"),
        (r#"{"id":4}"#, 4, "bad_args"),
        (r#"{"v":1,"id":5,"cmd":"dance"}"#, 5, "bad_args"),
        (r#"{"v":2,"id":6,"cmd":"status"}"#, 6, "version"),
    ] {
        client
            .to
            .write_all(format!("{line}\n").as_bytes())
            .await
            .unwrap();
        let reply = client.line().await.unwrap();
        assert_eq!(
            (&reply["id"], &reply["error"]["code"]),
            (&json!(id), &json!(code)),
            "{line}"
        );
    }
    // the connection still works, until a line that never ends
    client.call("status", json!({})).await.unwrap();
    let _ = client.to.write_all(&vec![b'x'; MAX_LINE]).await;
    assert_eq!(client.line().await.unwrap()["error"]["code"], "bad_args");
    assert_eq!(client.line().await, None);
    rig.ok("status", json!({})).await;
}

/// `echo … | nc -U`.
#[tokio::test(flavor = "multi_thread")]
async fn a_client_that_stops_writing_gets_its_reply() {
    let rig = Rig::new(vec![]).await;
    let mut client = rig.client().await;
    client
        .to
        .write_all(br#"{"v":1,"id":1,"cmd":"status"}"#)
        .await
        .unwrap();
    client.to.shutdown().await.unwrap();
    assert_eq!(client.line().await.unwrap()["ok"], true);
    assert_eq!(client.line().await, None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stuck_subscriber_is_dropped_and_holds_nobody_up() {
    let rig = Rig::new(vec![track(1, "a", 1, 60_000)]).await;
    let mut stuck = rig.client().await;
    stuck.subscribe(&["state"]).await;
    let mut other = rig.client().await;
    other.subscribe(&["state"]).await;
    rig.play_album("a").await;
    // far more than the socket's buffer and the outbox hold
    let mut steering = rig.client().await;
    for i in 0..4000 {
        let volume = json!({ "to": { "abs": i % 100 } });
        rig.render(1);
        steering.call("volume", volume).await.unwrap();
        while other.next("state").await["volume"] != i % 100 {}
    }
    let heard = rig.hear(300).await;
    assert!(heard[heard.len() - 1].0 > 0.0, "the music goes on");
    let mut lines = 0;
    while stuck.line().await.is_some() {
        lines += 1;
    }
    assert!(lines < 4000, "{lines}");
}

#[tokio::test(flavor = "multi_thread")]
async fn signed_out_is_told_to_everyone() {
    let rig = Rig::new(vec![track(1, "a", 1, 60_000)]).await;
    *rig.token.lock().unwrap() = None;
    let server = rig.ok("config.get", json!({ "key": "server" })).await["value"].clone();
    rig.ok("config.set", json!({ "key": "server", "value": server }))
        .await;
    for cmd in ["status", "play", "pause", "queue.list", "stop"] {
        assert_eq!(rig.code(cmd, json!({})).await, "not_signed_in", "{cmd}");
    }
    // these need no server
    rig.ok("config.get", json!({ "key": "name" })).await;
    rig.ok("outputs.list", json!({})).await;
    // already signed out: right after the reply, asked for or not
    let mut events = rig.client().await;
    assert_eq!(
        events.subscribe(&["queue", "later"]).await,
        json!({ "events": ["queue"] })
    );
    let first = events.event().await;
    assert_eq!(
        (&first["event"], &first["data"]["code"]),
        (&json!("error"), &json!("not_signed_in"))
    );

    // `tagave login` in another process
    *rig.token.lock().unwrap() = Some(crate::fake::TOKEN.into());
    rig.play_album("a").await;
    assert_eq!(events.event().await["event"], "queue");
    rig.hear(300).await;

    // signed out in Settings: the next call to the server finds out
    rig.fake.world().signed_out = true;
    assert_eq!(
        rig.code("play", json!({ "item": item("album", "a") }))
            .await,
        "not_signed_in"
    );
    assert_eq!(events.next("error").await["code"], "not_signed_in");
    assert_eq!(rig.code("status", json!({})).await, "not_signed_in");
    let silent = rig.hear(300).await;
    assert_eq!(silent[silent.len() - 1], (0.0, 0.0));
    // the same token stays refused without asking the server again
    let calls = rig.fake.world().calls.len();
    assert_eq!(rig.code("status", json!({})).await, "not_signed_in");
    assert_eq!(rig.fake.world().calls.len(), calls);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_proxy_s_401_is_an_error_and_not_a_sign_out() {
    let rig = Rig::new(vec![track(1, "a", 1, 60_000)]).await;
    rig.ok("status", json!({})).await;
    let mut events = rig.client().await;
    events.subscribe(&["error"]).await;
    rig.fake.world().proxy_401 = true;
    // the heartbeat
    assert_eq!(events.next("error").await["code"], "server");
    assert_eq!(
        rig.code("play", json!({ "item": item("album", "a") }))
            .await,
        "server"
    );
    let calls = rig.fake.world().calls.len();
    assert_eq!(rig.now().await, "-1 stopped 0");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(rig.fake.world().calls.len() <= calls + 3, "no retries");
}

/// A sign-in on `server` while the daemon reads the credentials for another.
#[tokio::test(flavor = "multi_thread")]
async fn a_new_server_is_used_at_once() {
    let (old, new) = (Fake::default(), Fake::default());
    old.world().tracks = vec![track(1, "old", 1, 5000)];
    new.world().tracks = vec![track(1, "new", 1, 5000)];
    let (old, new) = (old.serve().await, new.serve().await);
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("config.toml"),
        format!("server = \"{old}\"\n"),
    )
    .unwrap();
    // `Wait` holds back the old server's credentials, `Locked` refuses them
    let keychain = Arc::new(Mutex::new("wait"));
    let mut opts = opts(
        dir.path(),
        &Arc::new(Mutex::new(Some(crate::fake::TOKEN.into()))),
    );
    let (read, state, first) = (opts.creds.clone(), keychain.clone(), old.clone());
    let reading = Arc::new(Mutex::new(false));
    let started = reading.clone();
    opts.creds = Arc::new(move |server| {
        while server.as_str() == first && *state.lock().unwrap() == "wait" {
            *started.lock().unwrap() = true;
            std::thread::sleep(Duration::from_millis(2));
        }
        if server.as_str() == first && *state.lock().unwrap() == "locked" {
            return Err(tagave_api::CredsError::Locked);
        }
        read(server)
    });
    let socket = opts.paths.socket.clone();
    let daemon = tokio::spawn(run(opts));
    until(|| socket.exists()).await;
    let (mut a, mut b) = (
        Client::connect(&socket).await,
        Client::connect(&socket).await,
    );
    let set = |server: &str| json!({ "key": "server", "value": server });
    let play = |album: &str| json!({ "item": item("album", album) });

    let status = a.call("status", json!({}));
    let change = async {
        until(|| *reading.lock().unwrap()).await;
        b.call("config.set", set(&new)).await.unwrap();
        *keychain.lock().unwrap() = "open";
    };
    let _ = tokio::join!(status, change);
    b.call("play", play("new"))
        .await
        .expect("not the old server's session");

    // a line edited by hand comes in with any other change
    let config = dir.path().join("config.toml");
    let text = fs::read_to_string(&config).unwrap().replace(&new, &old);
    fs::write(&config, text).unwrap();
    b.call("config.set", json!({ "key": "name", "value": "Desk" }))
        .await
        .unwrap();
    b.call("play", play("old"))
        .await
        .expect("the edited server");

    // a locked keychain holds back its own server only
    b.call("config.set", set(&new)).await.unwrap();
    *keychain.lock().unwrap() = "locked";
    b.call("config.set", set(&old)).await.unwrap();
    b.call("status", json!({})).await.unwrap_err();
    b.call("config.set", set(&new)).await.unwrap();
    b.call("status", json!({}))
        .await
        .expect("the new server is not locked");
    b.call("quit", json!({})).await.unwrap();
    assert_eq!(daemon.await.unwrap(), Ok(()));
}

/// As `tagave login` does for another account.
#[tokio::test(flavor = "multi_thread")]
async fn setting_the_same_server_reads_the_credentials_again() {
    let rig = Rig::new(vec![track(1, "a", 1, 5000)]).await;
    rig.play_album("a").await;
    let server = rig.ok("config.get", json!({ "key": "server" })).await["value"].clone();
    // a token the server does not know
    *rig.token.lock().unwrap() = Some("other.sig".into());
    rig.ok("config.set", json!({ "key": "server", "value": server }))
        .await;
    let play = rig
        .call("play", json!({ "item": item("album", "a") }))
        .await;
    let code = play.map_err(|(code, _)| code);
    assert_eq!(code, Err("not_signed_in".into()), "the old token was used");
}

#[tokio::test(flavor = "multi_thread")]
async fn setting_the_same_server_with_the_same_credentials_changes_nothing() {
    let rig = Rig::new(vec![track(1, "a", 1, 60_000)]).await;
    rig.play_album("a").await;
    rig.hear(500).await;
    let queue = rig.ok("queue.list", json!({})).await;
    let server = rig.ok("config.get", json!({ "key": "server" })).await["value"].clone();
    let again = json!({ "key": "server", "value": server });
    rig.ok("config.set", again.clone()).await;
    let heard = rig.hear(500).await;
    let at = crate::count(heard[heard.len() - 1]);
    assert!((7500..=8000).contains(&at), "it plays on: {at}");
    assert_eq!(rig.ok("queue.list", json!({})).await, queue);

    // another account's
    *rig.token.lock().unwrap() = Some("other.sig".into());
    rig.ok("config.set", again).await;
    let silent = rig.hear(300).await;
    assert_eq!(silent[silent.len() - 1], (0.0, 0.0));
}

/// `tagave login` saves a new token while the daemon still reads the old one.
#[tokio::test(flavor = "multi_thread")]
async fn a_look_at_the_old_credentials_does_not_outlive_a_new_sign_in() {
    let fake = Fake::default();
    fake.world().tracks = vec![track(1, "a", 1, 5000)];
    let server = fake.serve().await;
    let dir = tempfile::tempdir().unwrap();
    let config = format!("server = \"{server}\"\n");
    fs::write(dir.path().join("config.toml"), config).unwrap();
    let token = Arc::new(Mutex::new(Some("old.sig".to_string())));
    let mut opts = opts(dir.path(), &token);
    // the first look has read the old token and is slow to come back
    let (reading, held) = (Arc::new(Mutex::new(false)), Arc::new(Mutex::new(true)));
    let (read, started, hold) = (opts.creds.clone(), reading.clone(), held.clone());
    opts.creds = Arc::new(move |server| {
        let creds = read(server);
        *started.lock().unwrap() = true;
        while *hold.lock().unwrap() {
            std::thread::sleep(Duration::from_millis(2));
        }
        creds
    });
    let socket = opts.paths.socket.clone();
    let daemon = tokio::spawn(run(opts));
    until(|| socket.exists()).await;
    let mut a = Client::connect(&socket).await;
    let mut b = Client::connect(&socket).await;
    let status = a.call("status", json!({}));
    let login = async {
        until(|| *reading.lock().unwrap()).await;
        *token.lock().unwrap() = Some(crate::fake::TOKEN.into());
        let same = json!({ "key": "server", "value": server });
        b.call("config.set", same).await.unwrap();
        *held.lock().unwrap() = false;
    };
    let _ = tokio::join!(status, login);
    let play = json!({ "item": item("album", "a") });
    b.call("play", play).await.expect("the new token is used");
    b.call("quit", json!({})).await.unwrap();
    assert_eq!(daemon.await.unwrap(), Ok(()));
}
