//! Queue commands, items, and who may use them.

use serde_json::{Value, json};

use crate::rig::{Rig, item, track, track_item, until};

fn album(of: u32) -> Vec<crate::fake::Track> {
    (1..=of).map(|n| track(n, "a", n, 20_000)).collect()
}

/// The queue as `revision: 1 2 3`, with the current entry in brackets.
async fn queue(rig: &Rig) -> (u64, String) {
    let queue = rig.ok("queue.list", json!({})).await;
    let items = queue["items"].as_array().unwrap().iter().enumerate();
    let items = items.map(|(i, track)| {
        let n = track["title"].as_str().unwrap().replace("Track ", "");
        if queue["index"] == i {
            format!("[{n}]")
        } else {
            n
        }
    });
    let shown = items.collect::<Vec<_>>().join(" ");
    (queue["revision"].as_u64().unwrap(), shown)
}

async fn shown(rig: &Rig) -> String {
    queue(rig).await.1
}

#[tokio::test(flavor = "multi_thread")]
async fn each_kind_of_item_plays() {
    let mut tracks = album(3);
    tracks.push(track(4, "b", 1, 20_000));
    let rig = Rig::new(tracks).await;
    for (what, wanted) in [
        (item("album", "a"), "[1] 2 3"),
        (item("playlist", "3-1"), "[3] 1"),
        // a track, then the rest of its album
        (track_item(2), "[2] 3"),
        (
            json!({ "kind": "artist", "id": null, "title": "Ada" }),
            "[1] 2 3 4",
        ),
    ] {
        rig.ok("play", json!({ "item": what })).await;
        assert_eq!(shown(&rig).await, wanted, "{what}");
    }
    let artist = json!({ "item": { "kind": "artist", "id": null, "title": "Ada" } });
    let queued = rig.ok("play", artist).await["queued"].clone();
    assert_eq!(
        queued,
        json!({ "tracks": 4, "total": null, "truncated": true })
    );
    let before = queue(&rig).await;
    for gone in [
        item("album", "gone"),
        item("album", ".."),
        item("track", "x"),
    ] {
        assert_eq!(rig.code("play", json!({ "item": gone })).await, "not_found");
    }
    assert_eq!(queue(&rig).await, before, "a failed play changes nothing");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_shuffled_track_stays_first() {
    let rig = Rig::new(album(9)).await;
    for _ in 0..3 {
        rig.ok("play", json!({ "item": track_item(1), "shuffle": true }))
            .await;
        let shown = shown(&rig).await;
        assert!(shown.starts_with("[1]") && shown.len() == 19, "{shown}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn entries_are_added_moved_and_removed() {
    let rig = Rig::new(album(5)).await;
    // an empty queue starts to play
    rig.ok("queue.add", json!({ "item": track_item(1) })).await;
    assert!(rig.now().await.starts_with("0 playing"));
    rig.ok("queue.add", json!({ "item": track_item(2) })).await;
    let added = rig.ok("queue.next", json!({ "item": track_item(3) })).await;
    assert_eq!(
        added,
        json!({ "tracks": 1, "total": 1, "truncated": false })
    );
    rig.ok("queue.add", json!({ "item": track_item(4), "next": true }))
        .await;
    assert_eq!(shown(&rig).await, "[1] 4 3 2");
    rig.ok("queue.move", json!({ "from": 0, "to": 2 })).await;
    assert_eq!(shown(&rig).await, "4 3 [1] 2");
    rig.ok("queue.remove", json!({ "indexes": [0, 1, 0] }))
        .await;
    assert_eq!(shown(&rig).await, "[1] 2");
    rig.ok("queue.jump", json!({ "index": 1 })).await;
    assert_eq!(shown(&rig).await, "1 [2]");
    // the current one goes: what follows plays, or nothing
    rig.ok("queue.jump", json!({ "index": 0 })).await;
    rig.ok("queue.remove", json!({ "indexes": [0] })).await;
    assert_eq!(
        (shown(&rig).await, rig.now().await),
        ("[2]".into(), "0 playing 0".into())
    );
    rig.ok("queue.remove", json!({ "indexes": [0] })).await;
    assert_eq!(queue(&rig).await, (0, String::new()));
    assert_eq!(rig.now().await, "-1 stopped 0");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_revision_is_about_the_entries_only() {
    let rig = Rig::new(album(3)).await;
    let mut events = rig.client().await;
    events.subscribe(&["queue"]).await;
    assert_eq!(queue(&rig).await.0, 0);
    rig.play_album("a").await;
    let first = queue(&rig).await.0;
    assert_eq!(events.next("queue").await["revision"], first);
    rig.hear(100).await;
    for (cmd, args) in [
        ("next", json!({})),
        ("pause", json!({})),
        ("seek", json!({ "to": { "abs": 5000 } })),
        ("queue.jump", json!({ "index": 0, "revision": first })),
        ("queue.move", json!({ "from": 1, "to": 1 })),
    ] {
        rig.ok(cmd, args).await;
        assert_eq!(queue(&rig).await.0, first, "{cmd}");
    }
    let mut seen = vec![first];
    for (cmd, args) in [
        (
            "queue.move",
            json!({ "from": 0, "to": 1, "revision": first }),
        ),
        ("queue.remove", json!({ "indexes": [0] })),
        ("queue.add", json!({ "item": track_item(1) })),
        ("queue.clear", json!({})),
        ("play", json!({ "item": item("album", "a") })),
        ("play", json!({ "item": item("album", "a") })),
    ] {
        rig.ok(cmd, args).await;
        let revision = queue(&rig).await.0;
        assert!(
            revision == 0 || !seen.contains(&revision),
            "{cmd}: {revision} again"
        );
        assert_eq!(revision == 0, cmd == "queue.clear");
        seen.push(revision);
    }
    let before = queue(&rig).await;
    for (cmd, args) in [
        ("queue.remove", json!({ "indexes": [0], "revision": first })),
        (
            "queue.move",
            json!({ "from": 0, "to": 1, "revision": first }),
        ),
        ("queue.jump", json!({ "index": 1, "revision": first })),
        ("queue.jump", json!({ "index": 1, "revision": 0 })),
    ] {
        assert_eq!(rig.code(cmd, args).await, "busy", "{cmd}");
    }
    for (cmd, args) in [
        ("queue.remove", json!({ "indexes": [0, 3] })),
        ("queue.move", json!({ "from": 0, "to": 3 })),
        ("queue.jump", json!({ "index": 3 })),
    ] {
        assert_eq!(rig.code(cmd, args).await, "bad_args", "{cmd}");
    }
    assert_eq!(queue(&rig).await, before, "nothing was done");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_play_that_comes_late_is_dropped() {
    for (cmd, args, wanted) in [
        ("play", json!({ "item": item("album", "b") }), "[2]"),
        ("stop", json!({}), ""),
    ] {
        let rig = Rig::new(vec![track(1, "slow", 1, 20_000), track(2, "b", 1, 20_000)]).await;
        rig.fake.world().slow_albums = vec!["slow".into()];
        let mut client = rig.client().await;
        let slow = async {
            client
                .call("play", json!({ "item": item("album", "slow") }))
                .await
        };
        let newer = async {
            let asked = || {
                rig.fake
                    .world()
                    .calls
                    .iter()
                    .any(|(path, _)| path.contains("/slow/"))
            };
            until(asked).await;
            rig.ok(cmd, args).await;
            rig.fake.world().slow_albums.clear();
        };
        let (slow, ()) = tokio::join!(slow, newer);
        assert_eq!(slow.unwrap_err().0, "busy", "{cmd}");
        assert_eq!(shown(&rig).await, wanted);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn tracks_that_are_not_available_are_passed_over() {
    let mut tracks = album(3);
    tracks[1].available = false;
    let mut gone = track(4, "gone", 1, 1000);
    gone.available = false;
    tracks.push(gone);
    let rig = Rig::new(tracks).await;
    rig.play_album("a").await;
    rig.ok("next", json!({})).await;
    assert_eq!(shown(&rig).await, "1 2 [3]");
    let jump = rig.call("queue.jump", json!({ "index": 1 })).await;
    assert_eq!(
        jump,
        Err(("not_found".into(), "The music folder is offline".into()))
    );
    assert_eq!(
        rig.code("play", json!({ "item": item("album", "gone") }))
            .await,
        "not_found"
    );
    assert_eq!(shown(&rig).await, "1 2 [3]");
}

#[tokio::test(flavor = "multi_thread")]
async fn what_comes_later_says_so() {
    let rig = Rig::new(album(1)).await;
    for (cmd, args) in [
        ("play", json!({ "query": ["blue"] })),
        ("queue.add", json!({ "kind": "album", "query": ["blue"] })),
        ("resolve", json!({ "query": ["blue"] })),
        ("search", json!({ "query": ["blue"] })),
        ("devices.list", json!({})),
        ("devices.send", json!({ "to": "kitchen" })),
        ("devices.here", json!({})),
        ("pause", json!({ "on": "kitchen" })),
        (
            "play",
            json!({ "item": item("album", "a"), "on": "kitchen" }),
        ),
    ] {
        let (code, message) = rig.call(cmd, args).await.unwrap_err();
        assert_eq!(code, "bad_args", "{cmd}");
        assert!(message.contains("cannot do that yet"), "{cmd}: {message}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_without_a_player() {
    let rig = Rig::new(album(1)).await;
    rig.fake.world().no_player = true;
    assert_eq!(
        rig.code("play", json!({ "item": item("album", "a") }))
            .await,
        "no_player"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn settings_are_read_and_written() {
    let rig = Rig::new(album(1)).await;
    let get = async |key: &str| rig.ok("config.get", json!({ "key": key })).await["value"].clone();
    assert_eq!(
        (get("crossfade").await, get("output").await),
        (json!("0"), Value::Null)
    );
    rig.ok("config.set", json!({ "key": "name", "value": "Desk" }))
        .await;
    assert_eq!(rig.ok("status", json!({})).await["device"]["name"], "Desk");
    let file = std::fs::read_to_string(rig.dir.path().join("config.toml")).unwrap();
    assert!(file.contains("name = \"Desk\""), "{file}");
    assert!(!file.contains(crate::fake::TOKEN));
    assert_eq!(
        rig.code("config.set", json!({ "key": "crossfade", "value": "99" }))
            .await,
        "bad_args"
    );
    assert_eq!(
        rig.code("config.get", json!({ "key": "nope" })).await,
        "bad_args"
    );
}
