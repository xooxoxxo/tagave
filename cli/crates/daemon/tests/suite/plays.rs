//! Play events on their way to the server, and the player's end.

use std::sync::atomic::Ordering;
use std::time::Duration;

use serde_json::{Value, json};
use tagave_daemon::{DaemonError, run};
use tokio::io::AsyncWriteExt;

use crate::rig::{Rig, item, opts, track, until};

#[tokio::test(flavor = "multi_thread")]
async fn an_event_is_tried_again_while_the_server_is_away() {
    let tracks = vec![track(1, "a", 1, 2000), track(2, "a", 2, 2000)];
    let rig = Rig::new(tracks).await;
    // a second address: the first one's port stays open
    let fake = &rig.fake;
    let (address, serving) = fake.serve_on("127.0.0.1:0").await;
    let server = format!("http://{address}/");
    rig.ok("config.set", json!({ "key": "server", "value": server }))
        .await;
    fake.world().no_keep_alive = true;
    rig.play_album("a").await;
    rig.settle().await;
    serving.abort();
    let _ = serving.await;
    // both tracks are loaded by now
    rig.hear(2500).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(rig.events(), [""; 0]);
    let _serving = fake.serve_on(&address.to_string()).await;
    rig.reported(&["now_playing 1", "completed 1", "now_playing 2"])
        .await;
}

/// It may have counted it: the server cannot tell a repeat.
#[tokio::test(flavor = "multi_thread")]
async fn an_event_without_an_answer_is_not_sent_twice() {
    let rig = Rig::new(vec![track(1, "a", 1, 5000), track(2, "a", 2, 5000)]).await;
    rig.fake.world().events_unanswered = true;
    rig.play_album("a").await;
    rig.hear(200).await;
    until(|| rig.events().len() == 1).await;
    rig.ok("next", json!({})).await;
    rig.hear(200).await;
    rig.reported(&["now_playing 1", "skipped 1", "now_playing 2"])
        .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_last_play_is_sent_on_quit() {
    let mut rig = Rig::new(vec![track(1, "a", 1, 5000)]).await;
    rig.play_album("a").await;
    rig.hear(1000).await;
    rig.ok("quit", json!({})).await;
    assert_eq!((&mut rig.daemon).await.unwrap(), Ok(()));
    assert_eq!(rig.events(), ["now_playing 1", "skipped 1"]);
    let played = rig.fake.world().played_ms[1];
    assert!((900..=1000).contains(&played), "{played}");
    let now = [Value::Null, Value::Null];
    assert_eq!(rig.fake.world().event_at, now, "the server's own time");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_daemon_ends_when_its_player_dies() {
    let mut rig = Rig::new(vec![]).await;
    rig.sound.panics.store(true, Ordering::Release);
    // the answer may not make it out
    let request = b"{\"v\":1,\"id\":1,\"cmd\":\"outputs.list\"}\n";
    let mut client = rig.client().await;
    client.to.write_all(request).await.unwrap();
    let ended = tokio::time::timeout(Duration::from_secs(10), &mut rig.daemon).await;
    let ended = ended.expect("it ends").unwrap();
    assert_eq!(ended.unwrap_err().exit_code(), 1);
    assert!(!rig.socket().exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn after_a_pause_a_late_play_does_not_start() {
    for (cmd, pending) in [
        ("pause", "play"),
        ("pause", "queue.add"),
        ("stop", "queue.add"),
        ("queue.clear", "queue.add"),
    ] {
        let case = format!("{pending}, then {cmd}");
        let rig = Rig::new(vec![track(1, "slow", 1, 5000)]).await;
        rig.fake.world().slow_albums = vec!["slow".into()];
        let mut client = rig.client().await;
        let slow = client.call(pending, json!({ "item": item("album", "slow") }));
        let meanwhile = async {
            let asked = || {
                let world = rig.fake.world();
                world.calls.iter().any(|(path, _)| path.contains("/slow/"))
            };
            until(asked).await;
            let answer = rig.call(cmd, json!({})).await;
            rig.fake.world().slow_albums.clear();
            answer
        };
        let (late, answer) = tokio::join!(slow, meanwhile);
        rig.settle().await;
        let heard = rig.render(200);
        assert!(heard.iter().all(|f| *f == (0.0, 0.0)), "{case}");
        assert!(!rig.now().await.contains("playing"), "{case}");
        assert_eq!(answer, Ok(Value::Null), "{case}");
        if cmd == "queue.clear" {
            assert_eq!(late.unwrap_err().0, "busy", "{case}");
            continue;
        }
        late.unwrap();
        // it waits in the queue
        rig.ok("play", json!({})).await;
        rig.hear(200).await;
        assert!(rig.now().await.starts_with("0 playing"), "{case}");
    }
}

/// The old daemon's leave would take the new one's device off the list:
/// the next daemon starts only after it, or after the flush time.
#[tokio::test(flavor = "multi_thread")]
async fn a_new_daemon_starts_after_the_old_one_left() {
    let mut rig = Rig::new(vec![track(1, "a", 1, 5000)]).await;
    rig.play_album("a").await;
    rig.hear(200).await;
    rig.fake.world().presence.hold_leaves = true;
    rig.ok("quit", json!({})).await;
    until(|| rig.fake.world().presence.leaving > 0).await;
    // one that starts runs until it is told to quit
    let early = run(opts(rig.dir.path(), &rig.token));
    let early = tokio::time::timeout(Duration::from_secs(2), early).await;
    assert_eq!(early, Ok(Err(DaemonError::AlreadyRunning)));
    rig.fake.world().presence.hold_leaves = false;
    assert_eq!((&mut rig.daemon).await.unwrap(), Ok(()));
    assert_eq!(rig.fake.world().presence.left.len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_daemon_can_start_while_the_old_one_sends_its_last_events() {
    let mut rig = Rig::new(vec![track(1, "a", 1, 5000)]).await;
    rig.fake.world().events_held = true;
    rig.play_album("a").await;
    rig.hear(200).await;
    until(|| rig.events().len() == 1).await;
    rig.ok("quit", json!({})).await;
    until(|| !rig.socket().exists()).await;
    // `tagave logout` waits for this one before it ends the sign-in
    let alive = std::fs::File::open(rig.socket().with_extension("alive")).unwrap();
    assert!(alive.try_lock().is_err());
    let (dir, token) = (rig.dir.path().to_owned(), rig.token.clone());
    let new = tokio::spawn(async move {
        loop {
            // the lock goes a moment after the socket file
            match run(opts(&dir, &token)).await {
                Err(DaemonError::AlreadyRunning) => tokio::task::yield_now().await,
                ended => return ended,
            }
        }
    });
    until(|| rig.socket().exists()).await;
    assert!(!rig.daemon.is_finished(), "the old one still waits");
    rig.ok("status", json!({})).await;
    rig.fake.world().events_held = false;
    assert_eq!((&mut rig.daemon).await.unwrap(), Ok(()));
    // it took neither the new socket nor the lock with it
    rig.ok("status", json!({})).await;
    let third = run(opts(rig.dir.path(), &rig.token)).await;
    assert_eq!(third, Err(DaemonError::AlreadyRunning));
    rig.ok("quit", json!({})).await;
    assert_eq!(new.await.unwrap(), Ok(()));
    alive.try_lock().unwrap();
}
