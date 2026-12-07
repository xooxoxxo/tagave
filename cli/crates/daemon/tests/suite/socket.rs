//! Taking the socket, clients, and signing out.

use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;
use tagave_daemon::{DaemonError, MAX_LINE, run};
use tokio::io::AsyncWriteExt;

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
async fn a_folder_that_is_a_symlink_or_not_ours_is_refused() {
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

    // root's; the check comes before anything is made in it
    let mut not_ours = opts(dir.path(), &Arc::default());
    not_ours.paths.socket = "/usr/tagave-test.sock".into();
    let refused = run(not_ours).await;
    assert!(
        matches!(&refused, Err(DaemonError::Socket(why)) if why.contains("someone else")),
        "{refused:?}"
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
    rig.fake.world().proxy_401 = true;
    assert_eq!(
        rig.code("play", json!({ "item": item("album", "a") }))
            .await,
        "server"
    );
    let calls = rig.fake.world().calls.len();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(rig.fake.world().calls.len(), calls, "no retries");
    assert_eq!(rig.now().await, "-1 stopped 0");
}
