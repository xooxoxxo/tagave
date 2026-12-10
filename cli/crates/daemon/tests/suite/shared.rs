//! The heartbeat, the queue that the devices share, and a server that goes
//! away.

use std::time::{Duration, Instant};

use serde_json::json;
use tagave_daemon::Tuning;

use crate::rig::{TUNING, item, until};
use crate::*;

#[tokio::test(flavor = "multi_thread")]
async fn the_heartbeat_tells_what_this_terminal_does() {
    let rig = desk().await;
    let first = presence(&rig).beats[0].clone();
    assert_eq!(
        first,
        json!({ "deviceId": DESK, "name": "Desk", "track": null, "index": -1, "positionMs": 0,
            "playing": false, "blocked": false, "volume": 1.0, "hidden": false, "casting": null,
            "kind": "terminal" })
    );
    plays(&rig, "a").await;
    until(|| presence(&rig).beats.last().unwrap()["playing"] == true).await;
    let beat = presence(&rig).beats.last().unwrap().clone();
    assert_eq!(
        (&beat["index"], &beat["track"]["title"]),
        (&json!(0), &json!("Track 1"))
    );
    rig.hear(500).await;
    rig.ok("quit", json!({})).await;
    until(|| rig.daemon.is_finished()).await;
    assert_eq!(presence(&rig).left, [DESK]);
    let place = presence(&rig).queue.as_ref().unwrap().position_ms;
    assert!((400..=700).contains(&place), "the place is saved: {place}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_play_on_another_device_stops_this_one() {
    let rig = desk().await;
    plays(&rig, "a").await;
    let mut events = rig.client().await;
    events.subscribe(&["track", "queue"]).await;
    // it does not wait for the queue to be read
    presence(&rig).hold_reads = 1;
    kitchen_plays(&rig, &[4, 5], 1);
    shows(&rig, "Kitchen 5 playing").await;
    assert!(silent(&rig).await);
    presence(&rig).hold_reads = 0;
    assert_eq!(rig.ok("status", json!({})).await["here"], false);
    assert_eq!(queue(&rig).await.0, "4 [5]");
    assert_eq!(events.next("track").await["reason"], "transfer");
    assert_eq!(presence(&rig).queue.as_ref().unwrap().device, KITCHEN);
}

#[tokio::test(flavor = "multi_thread")]
async fn of_two_terminals_the_last_one_to_play_plays() {
    let desk = desk().await;
    let attic = terminal(&desk.fake, "attic-001", "Attic", TUNING).await;
    plays(&desk, "a").await;
    shows(&attic, "Desk 1 playing").await;
    attic.play_album("b").await;
    shows(&desk, "Attic 4 playing").await;
    assert!(silent(&desk).await);
    assert_eq!(heard(&attic).await, 4);
    assert_eq!(queue(&desk).await.0, "[4] 5");
    // and back, with the music
    desk.ok("devices.here", json!({})).await;
    shows(&attic, "Desk 4 playing").await;
    assert!(silent(&attic).await);
    // and there again
    desk.ok("devices.send", json!({ "to": "attic" })).await;
    shows(&desk, "Attic 4 playing").await;
    assert_eq!(heard(&attic).await, 4);
}

/// The kitchen's play reached the server first, and its event comes while the
/// answer to the play here is still on its way.
#[tokio::test(flavor = "multi_thread")]
async fn the_server_s_order_decides_between_two_plays() {
    for kitchen_last in [false, true] {
        let rig = desk().await;
        let play = || kitchen_plays(&rig, &[4, 5], 0);
        presence(&rig).hold_writes = true;
        if !kitchen_last {
            play();
        }
        rig.play_album("a").await;
        owns(&rig, DESK).await;
        if kitchen_last {
            play();
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        presence(&rig).hold_writes = false;
        if kitchen_last {
            shows(&rig, "Kitchen 4 playing").await;
            assert!(silent(&rig).await);
        } else {
            tokio::time::sleep(Duration::from_millis(100)).await;
            assert_eq!(heard(&rig).await, 1);
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_edit_elsewhere_joins_what_plays() {
    let rig = desk().await;
    plays(&rig, "a").await;
    let (_, before) = queue(&rig).await;
    presence(&rig).writes_as(KITCHEN, "edit", &[4, 1, 3], 1);
    until_queue(&rig, "4 [1] 3").await;
    assert!(queue(&rig).await.1 > before);
    assert_eq!(heard(&rig).await, 1, "it plays on");
    rig.ok("next", json!({})).await;
    assert_eq!(status(&rig).await, "Desk 3 playing");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_clear_elsewhere_stops_this_one_which_follows_the_next_play() {
    let rig = desk().await;
    plays(&rig, "a").await;
    rig.ok("next", json!({})).await;
    until(|| presence(&rig).queue.as_ref().unwrap().revision > 1).await;
    presence(&rig).clear();
    shows(&rig, "Desk - stopped").await;
    assert!(silent(&rig).await);
    // the revisions start again
    kitchen_plays(&rig, &[4, 5], 0);
    shows(&rig, "Kitchen 4 playing").await;
    assert_eq!(queue(&rig).await.0, "[4] 5");
    // without the stop in between
    plays(&rig, "a").await;
    presence(&rig).clear();
    kitchen_plays(&rig, &[4, 5], 1);
    shows(&rig, "Kitchen 5 playing").await;
    assert!(silent(&rig).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_save_that_waits_is_dropped_by_a_clear() {
    let rig = desk_with(Tuning {
        save: Duration::from_millis(400),
        ..TUNING
    })
    .await;
    plays(&rig, "a").await;
    rig.ok("next", json!({})).await;
    presence(&rig).clear();
    shows(&rig, "Desk - stopped").await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(modes(&rig), ["play"]);
    assert!(presence(&rig).queue.is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_track_that_left_the_library_moves_the_revision() {
    let rig = desk().await;
    kitchen_plays(&rig, &[1, 2, 3], 0);
    shows(&rig, "Kitchen 1 playing").await;
    let (_, before) = queue(&rig).await;
    // the same queue on the server, read again
    presence(&rig).gone = vec![2];
    presence(&rig).drop_streams();
    until_queue(&rig, "[1] 3").await;
    let (_, after) = queue(&rig).await;
    assert!(after > before);
    let stale = json!({ "indexes": [1], "revision": before });
    assert_eq!(rig.code("queue.remove", stale).await, "busy");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_queue_can_be_changed_while_another_device_plays_it() {
    let rig = desk().await;
    kitchen_plays(&rig, &[1, 2, 3], 1);
    shows(&rig, "Kitchen 2 playing").await;
    rig.ok("queue.next", json!({ "item": item("album", "b") }))
        .await;
    assert_eq!(queue(&rig).await.0, "1 [2] 4 5 3");
    rig.ok("queue.remove", json!({ "indexes": [0, 3] })).await;
    assert_eq!(queue(&rig).await.0, "[2] 4 3");
    rig.ok("queue.move", json!({ "from": 2, "to": 1 })).await;
    assert_eq!(queue(&rig).await.0, "[2] 3 4");
    assert_eq!(
        rig.code("queue.remove", json!({ "indexes": [0] })).await,
        "busy"
    );
    // written over a change this terminal has not seen
    presence(&rig).quietly = true;
    presence(&rig).writes_as(KITCHEN, "save", &[2, 3, 4, 1], 0);
    presence(&rig).quietly = false;
    rig.ok("queue.remove", json!({ "indexes": [1] })).await;
    assert_eq!(queue(&rig).await.0, "[2] 4 1");
    let saved = presence(&rig).queue.clone().unwrap();
    assert_eq!((saved.items.len(), saved.device.as_str()), (3, KITCHEN));
    assert!(modes(&rig).iter().all(|mode| mode == "edit"));
    rig.ok("queue.clear", json!({})).await;
    assert_eq!(queue(&rig).await.0, "[2]");
    assert_eq!(status(&rig).await, "Kitchen 2 playing");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_daemon_finds_the_queue_where_it_was() {
    let fake = fake::Fake::default();
    fake.world().tracks = tracks();
    fake.world().presence.writes_as(DESK, "play", &[1, 2, 3], 2);
    let rig = terminal(&fake, DESK, "Desk", TUNING).await;
    assert_eq!(status(&rig).await, "Desk 3 paused");
    assert!(modes(&rig).is_empty(), "looking writes nothing");
    rig.ok("play", json!({})).await;
    assert_eq!(heard(&rig).await, 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_heartbeat_that_is_refused_signs_out() {
    let rig = desk().await;
    plays(&rig, "a").await;
    let mut events = rig.client().await;
    events.subscribe(&["queue"]).await;
    rig.fake.world().signed_out = true;
    let calls = rig.fake.world().calls.len();
    loop {
        let event = events.event().await;
        if event["event"] == "error" {
            assert_eq!(event["data"]["code"], "not_signed_in");
            break;
        }
    }
    for cmd in ["status", "play", "pause", "next", "devices.list"] {
        assert_eq!(rig.code(cmd, json!({})).await, "not_signed_in", "{cmd}");
    }
    assert!(silent(&rig).await);
    tokio::time::sleep(Duration::from_millis(600)).await;
    let after = rig.fake.world().calls[calls..].to_vec();
    assert!(
        after.len() <= 2,
        "the heartbeat and at most one more: {after:?}"
    );
}

/// Real waits: 1 s and 2 s are the stream's own.
#[tokio::test(flavor = "multi_thread")]
async fn music_plays_on_while_the_server_is_away() {
    let rig = desk().await;
    plays(&rig, "a").await;
    until(|| presence(&rig).opened.len() == 1).await;
    presence(&rig).go_away();
    assert_eq!(heard(&rig).await, 1);
    until(|| presence(&rig).opened.len() == 3).await;
    // meanwhile, on another network
    presence(&rig).writes_as(KITCHEN, "edit", &[1, 5], 0);
    assert_eq!(heard(&rig).await, 1);
    presence(&rig).away = false;
    let back = Instant::now();
    until_queue(&rig, "[1] 5").await;
    // the stream's own wait is 4 s by now: the first call that works ends it
    until(|| presence(&rig).opened.len() == 4).await;
    assert!(back.elapsed() < Duration::from_secs(3));
    assert_eq!(heard(&rig).await, 1);
    let opened = presence(&rig).opened.clone();
    let wait = opened[2] - opened[1];
    assert!(wait >= Duration::from_millis(1950), "{wait:?}");
}

/// Real wait: `play` gives the slow write 3 s.
#[tokio::test(flavor = "multi_thread")]
async fn a_play_while_an_edit_is_written_keeps_the_edit() {
    let rig = desk().await;
    kitchen_plays(&rig, &[1, 2], 0);
    presence(&rig).browser(KITCHEN, Some((1, 0)), false, 0);
    shows(&rig, "Kitchen 1 paused").await;
    presence(&rig).offline(KITCHEN);
    shows(&rig, "Desk 1 paused").await;
    presence(&rig).hold_writes = true;
    // `play` would wait for a queue that it knows to be newer
    presence(&rig).quietly = true;
    let add = rig.ok("queue.add", json!({ "item": item("album", "b") }));
    let play = async {
        until(|| !presence(&rig).writes.is_empty()).await;
        rig.ok("play", json!({})).await;
        presence(&rig).hold_writes = false;
    };
    tokio::join!(add, play);
    owns(&rig, DESK).await;
    assert_eq!(queue(&rig).await.0, "[1] 2 4 5");
    assert_eq!(presence(&rig).queue.as_ref().unwrap().items.len(), 4);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_command_brings_back_a_connection_that_was_given_up() {
    for cmd in ["devices.here", "play", "toggle"] {
        let rig = desk().await;
        kitchen_plays(&rig, &[1, 2], 1);
        presence(&rig).browser(KITCHEN, Some((2, 1)), false, 0);
        shows(&rig, "Kitchen 2 paused").await;
        let mut events = rig.client().await;
        events.subscribe(&["error"]).await;
        rig.fake.world().proxy_401 = true;
        assert_eq!(events.next("error").await["code"], "server");
        rig.fake.world().proxy_401 = false;
        let opened = presence(&rig).opened.len();
        rig.ok(cmd, json!({})).await;
        until(|| presence(&rig).opened.len() > opened).await;
    }
}

/// Its own state comes a moment after its play.
#[tokio::test(flavor = "multi_thread")]
async fn a_device_whose_track_is_not_in_the_queue_causes_few_reads() {
    let rig = desk().await;
    kitchen_plays(&rig, &[1, 2], 0);
    shows(&rig, "Kitchen 1 playing").await;
    let before = presence(&rig).reads;
    presence(&rig).writes_as(KITCHEN, "play", &[4, 5], 0);
    for at in 0..4 {
        tokio::time::sleep(Duration::from_millis(260)).await;
        presence(&rig).browser(KITCHEN, Some((1, 0)), true, 1000 * at);
    }
    let reads = presence(&rig).reads - before;
    assert!(reads <= 3, "{reads} reads");
    presence(&rig).browser(KITCHEN, Some((4, 0)), true, 0);
    shows(&rig, "Kitchen 4 playing").await;
    assert_eq!(queue(&rig).await.0, "[4] 5");
}

#[tokio::test(flavor = "multi_thread")]
async fn another_device_s_states_cause_no_heartbeats() {
    let rig = desk_with(Tuning {
        heartbeat: Duration::from_secs(60),
        ..TUNING
    })
    .await;
    kitchen_plays(&rig, &[1, 2, 3], 0);
    shows(&rig, "Kitchen 1 playing").await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    let before = presence(&rig).beats.len();
    for n in [2, 3, 1] {
        presence(&rig).browser(KITCHEN, Some((n, i64::from(n) - 1)), true, 0);
        shows(&rig, &format!("Kitchen {n} playing")).await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(presence(&rig).beats.len(), before);
}

/// The other device inserted above them, and this terminal has not heard.
#[tokio::test(flavor = "multi_thread")]
async fn an_edit_made_again_means_the_same_tracks() {
    for (cmd, args, wanted) in [
        ("queue.remove", json!({ "indexes": [1] }), "[1] 4 3"),
        ("queue.move", json!({ "from": 2, "to": 1 }), "[1] 4 3 2"),
    ] {
        let rig = desk().await;
        kitchen_plays(&rig, &[1, 2, 3], 0);
        shows(&rig, "Kitchen 1 playing").await;
        assert_eq!(queue(&rig).await.0, "[1] 2 3");
        presence(&rig).quietly = true;
        presence(&rig).writes_as(KITCHEN, "save", &[1, 4, 2, 3], 0);
        presence(&rig).quietly = false;
        rig.ok(cmd, args).await;
        assert_eq!(queue(&rig).await.0, wanted, "{cmd}");
    }
}

/// "Next" is after the track that played when it was asked for.
#[tokio::test(flavor = "multi_thread")]
async fn an_edit_is_made_here_as_it_was_written() {
    let rig = desk().await;
    plays(&rig, "a").await;
    until(|| modes(&rig).contains(&"save".to_string())).await;
    let writes = modes(&rig).len();
    presence(&rig).hold_writes = true;
    let add = rig.ok("queue.next", json!({ "item": item("album", "b") }));
    let next = async {
        until(|| modes(&rig).len() > writes).await;
        rig.ok("next", json!({})).await;
        presence(&rig).hold_writes = false;
    };
    tokio::join!(add, next);
    assert_eq!(queue(&rig).await.0, "1 4 5 [2] 3");
}

/// Taking out every entry here does not take out one that another device
/// added meanwhile, unheard.
#[tokio::test(flavor = "multi_thread")]
async fn emptying_the_queue_keeps_an_unheard_addition() {
    for with_revision in [false, true] {
        let rig = desk().await;
        plays(&rig, "a").await;
        let revision = queue(&rig).await.1;
        presence(&rig).quietly = true;
        presence(&rig).edits(&[1, 2, 3, 4]);
        presence(&rig).quietly = false;
        let mut args = json!({ "indexes": [0, 1, 2] });
        if with_revision {
            args["revision"] = json!(revision);
            assert_eq!(rig.code("queue.remove", args).await, "busy");
            assert_eq!(kept(&rig), format!("{DESK} [1, 2, 3, 4]"));
        } else {
            rig.ok("queue.remove", args).await;
            assert_eq!(kept(&rig), format!("{DESK} [4]"));
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_working_player_refuses_to_confirm_a_different_login() {
    let rig = desk().await;
    rig.ok("status", json!({})).await;
    let wrong = tagave_api::Secret::new("not-the-current-session").session_fingerprint();
    assert_eq!(
        rig.code("login.check", json!({ "fingerprint": wrong }))
            .await,
        "not_signed_in"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_clear_leaves_a_newer_devices_queue_alone() {
    let rig = desk().await;
    plays(&rig, "a").await;
    until(|| modes(&rig).contains(&"save".to_string())).await;
    presence(&rig).quietly = true;
    presence(&rig).writes_as(KITCHEN, "play", &[4, 5], 0);
    assert_eq!(rig.code("queue.clear", json!({})).await, "busy");
    assert_eq!(kept(&rig), format!("{KITCHEN} [4, 5]"));
}

/// A clear asked for while another edit is written waits for it; the sign-in
/// changes meanwhile (`tagave login` as somebody else). The clear was not
/// asked of the new one, so it is not made.
#[tokio::test(flavor = "multi_thread")]
async fn an_edit_is_not_made_by_the_next_sign_in() {
    let rig = desk().await;
    plays(&rig, "a").await;
    until(|| modes(&rig).contains(&"save".to_string())).await;
    let writes = modes(&rig).len();
    presence(&rig).hold_writes = true;
    let add = rig.call("queue.next", json!({ "item": item("album", "b") }));
    let clear = async {
        until(|| modes(&rig).len() > writes).await;
        rig.call("queue.clear", json!({})).await
    };
    let swap = async {
        until(|| modes(&rig).len() > writes).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        rig.fake.world().earlier_token = Some("other.sig");
        *rig.token.lock().unwrap() = Some("other.sig".into());
        let server = rig.ok("config.get", json!({ "key": "server" })).await["value"].clone();
        rig.ok("config.set", json!({ "key": "server", "value": server }))
            .await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        presence(&rig).hold_writes = false;
    };
    let (_, cleared, ()) = tokio::join!(add, clear, swap);
    assert!(cleared.is_err(), "{cleared:?}");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(presence(&rig).queue.is_some(), "the queue was deleted");
}

/// The track that played was taken out: the next one is saved at its start,
/// not at the place the old one had reached.
#[tokio::test(flavor = "multi_thread")]
async fn taking_out_the_current_track_saves_the_next_at_its_start() {
    let rig = desk().await;
    plays(&rig, "a").await;
    rig.ok("seek", json!({ "to": { "abs": 60_000 } })).await;
    until(|| presence(&rig).writes.last().unwrap()["positionMs"] == 60_000).await;
    let writes = presence(&rig).writes.len();
    rig.ok("queue.remove", json!({ "indexes": [0] })).await;
    let write = presence(&rig).writes[writes].clone();
    assert_eq!(write["items"].as_array().unwrap().len(), 2);
    assert_eq!(
        (&write["index"], &write["positionMs"]),
        (&json!(0), &json!(0))
    );
}

/// Taking out the last entries writes an empty queue at the revision it was
/// planned on, and nothing more: no unconditional delete after it, which
/// could take a newer queue from another device.
#[tokio::test(flavor = "multi_thread")]
async fn emptying_the_queue_leaves_the_empty_queue() {
    let rig = desk().await;
    plays(&rig, "a").await;
    rig.ok("queue.remove", json!({ "indexes": [0, 1, 2] }))
        .await;
    assert_eq!(kept(&rig), format!("{DESK} []"));
    assert_eq!(queue(&rig).await.0, "");
}
