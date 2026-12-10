//! Steering the other devices, and moving the music.

use std::time::Duration;

use serde_json::{Value, json};
use tagave_daemon::Tuning;

use crate::rig::{TUNING, item, until};
use crate::*;

/// `action value index` of each command sent to a browser.
fn sent(rig: &Rig) -> Vec<String> {
    let commands = std::mem::take(&mut presence(rig).commands);
    let show = |c: &Value| {
        assert_eq!(c["from"], DESK);
        let text = format!("{} {} {}", c["action"], c["value"], c["index"]);
        text.replace(['"'], "").replace(" null", "")
    };
    commands.iter().map(show).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn without_on_the_device_that_plays_is_steered() {
    let rig = desk().await;
    kitchen_plays(&rig, &[1, 2, 3], 1);
    shows(&rig, "Kitchen 2 playing").await;
    for (cmd, args, wanted) in [
        ("seek", json!({ "to": { "abs": 90_000 } }), "seek 90.0"),
        ("volume", json!({ "to": { "abs": 70 } }), "volume 0.7"),
        ("volume", json!({ "to": { "rel": 5 } }), "volume 0.75"),
        ("volume", json!({ "to": { "rel": 5 } }), "volume 0.8"),
        ("next", json!({}), "next"),
        ("previous", json!({}), "previous"),
        ("queue.jump", json!({ "index": 2 }), "index 2"),
        ("pause", json!({}), "pause"),
        ("toggle", json!({}), "play"),
        ("toggle", json!({}), "pause"),
        ("play", json!({}), "play"),
        ("stop", json!({}), "pause"),
        ("seek", json!({ "to": { "abs": 10_000 } }), "seek 10.0"),
        // it is paused, so the place stands still
        ("seek", json!({ "to": { "rel": -4000 } }), "seek 6.0"),
        ("pause", json!({ "on": "kit" }), "pause"),
    ] {
        // the fake's browser never answers, so only the next heartbeat of
        // this terminal would take back what was shown at once
        rig.ok(cmd, args).await;
        assert_eq!(sent(&rig), [wanted], "{cmd}");
    }
    assert_eq!(
        rig.code("queue.jump", json!({ "index": 9 })).await,
        "bad_args"
    );
    // not there: nothing plays on this machine
    for cmd in ["pause", "next", "stop"] {
        assert_eq!(rig.code(cmd, json!({ "on": "here" })).await, "not_found");
    }
    rig.ok("volume", json!({ "to": { "abs": 30 }, "on": "here" }))
        .await;
    assert_eq!(sent(&rig), Vec::<String>::new());
    until(|| presence(&rig).beats.last().unwrap()["volume"] == 0.3).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn devices_are_listed_and_found_by_name() {
    let rig = desk().await;
    presence(&rig).browser(KITCHEN, None, false, 0);
    presence(&rig).browser(PHONE, None, false, 0);
    presence(&rig).offline(PHONE);
    let mut list = Value::Null;
    for _ in 0..1000 {
        list = rig.ok("devices.list", json!({})).await["devices"].clone();
        if list[2]["online"] == false {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let show = |d: &Value| format!("{} {} {} {}", d["n"], d["name"], d["online"], d["here"]);
    let list: Vec<_> = list.as_array().unwrap().iter().map(show).collect();
    let wanted = [
        r#"1 "Desk" true true"#,
        r#"2 "Kitchen" true false"#,
        r#"3 "Phone" false false"#,
    ];
    assert_eq!(list, wanted);
    for (on, code) in [
        ("phone", "device_offline"),
        ("3", "device_offline"),
        ("garage", "not_found"),
        // online, but it has no music
        ("2", "not_found"),
    ] {
        assert_eq!(rig.code("pause", json!({ "on": on })).await, code, "{on}");
    }
}

/// Nothing of it can play: the kitchen's queue stays as it was.
#[tokio::test(flavor = "multi_thread")]
async fn an_album_that_cannot_play_is_not_handed_off() {
    let fake = crate::fake::Fake::default();
    let mut gone = crate::rig::track(6, "c", 1, 120_000);
    gone.available = false;
    fake.world().tracks = [tracks(), vec![gone]].concat();
    let rig = terminal(&fake, DESK, "Desk", TUNING).await;
    presence(&rig).browser(KITCHEN, Some((4, 0)), true, 0);
    listed(&rig, KITCHEN).await;
    plays(&rig, "b").await;
    let play = json!({ "item": item("album", "c"), "on": "kitchen" });
    assert_eq!(rig.code("play", play).await, "not_found");
    assert!(presence(&rig).handoffs.is_empty());
    assert_eq!(kept(&rig), format!("{DESK} [4, 5]"));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_album_plays_on_another_device_with_one_call() {
    let rig = desk().await;
    presence(&rig).browser(KITCHEN, Some((4, 0)), true, 0);
    listed(&rig, KITCHEN).await;
    presence(&rig).answers.insert(KITCHEN.into(), "playing");
    plays(&rig, "b").await;
    let play = json!({ "item": item("album", "a"), "on": "kitchen" });
    let writes = modes(&rig).len();
    let played = rig.ok("play", play.clone()).await;
    assert_eq!(
        played,
        json!({ "device": { "id": KITCHEN, "name": "Kitchen" }, "waiting_for_tap": false,
            "queued": { "tracks": 3, "total": 3, "truncated": false } })
    );
    let handoff = presence(&rig).handoffs.pop().unwrap();
    assert_eq!(
        (
            &handoff["deviceId"],
            &handoff["index"],
            &handoff["positionMs"]
        ),
        (&json!(KITCHEN), &json!(0), &json!(0))
    );
    assert_eq!(
        handoff["context"],
        json!({ "kind": "album", "id": "a", "name": "a" })
    );
    assert_eq!(handoff["items"].as_array().unwrap().len(), 3);
    assert_eq!(modes(&rig).len(), writes, "no write of its own");
    assert!(presence(&rig).commands.is_empty(), "no command of its own");
    assert!(silent(&rig).await);
    shows(&rig, "Kitchen 1 playing").await;

    presence(&rig).answers.insert(KITCHEN.into(), "blocked");
    assert_eq!(rig.ok("play", play).await["waiting_for_tap"], true);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_that_cannot_play_leaves_the_queue_alone() {
    let rig = desk().await;
    plays(&rig, "b").await;
    joins(&rig, KITCHEN).await;
    let on = |album: &str| json!({ "item": item("album", album), "on": KITCHEN });
    let revision = || presence(&rig).queue.as_ref().unwrap().revision;
    // the place saved at the start
    until(|| modes(&rig).contains(&"save".to_string())).await;
    let before = revision();
    presence(&rig).gone = vec![1, 2, 3];
    assert_eq!(rig.code("play", on("a")).await, "not_found");
    // online in the list, and gone when the server looks
    for (_, device) in presence(&rig).devices.iter_mut() {
        device.online &= device.state["kind"] != "browser";
    }
    assert_eq!(rig.code("play", on("a")).await, "device_offline");
    assert_eq!(revision(), before);
    assert_eq!(heard(&rig).await, 4, "it plays on");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_that_stays_quiet_is_not_responding() {
    let rig = desk_with(Tuning {
        respond: Duration::from_millis(300),
        ..TUNING
    })
    .await;
    // it plays something else, and goes on with that
    presence(&rig).writes_as(KITCHEN, "play", &[4], 0);
    presence(&rig).browser(KITCHEN, Some((4, 0)), true, 0);
    shows(&rig, "Kitchen 4 playing").await;
    let play = json!({ "item": item("album", "a"), "on": "kitchen" });
    let quiet = ("device_offline".into(), "Kitchen: not responding".into());
    assert_eq!(rig.call("play", play).await, Err(quiet));
}

#[tokio::test(flavor = "multi_thread")]
async fn send_moves_the_music_and_stops_here_once_it_plays_there() {
    let rig = desk().await;
    joins(&rig, KITCHEN).await;
    plays(&rig, "a").await;
    rig.ok("next", json!({})).await;
    rig.ok("pause", json!({})).await;
    rig.ok("seek", json!({ "to": { "abs": 90_000 } })).await;
    let mut client = rig.client().await;
    let send = async {
        client
            .call("devices.send", json!({ "to": "kitchen" }))
            .await
    };
    let kitchen = async {
        until(|| !presence(&rig).commands.is_empty()).await;
        let queue = presence(&rig).queue.clone().unwrap();
        assert_eq!((queue.index, queue.position_ms), (1, 90_000), "saved first");
        assert_eq!(
            status(&rig).await,
            "Desk 2 paused",
            "not before it plays there"
        );
        presence(&rig).browser(KITCHEN, Some((2, 1)), true, 90_000);
    };
    let (moved, ()) = tokio::join!(send, kitchen);
    assert_eq!(moved.unwrap()["device"]["name"], "Kitchen");
    assert_eq!(sent(&rig), ["transfer 90.0 1"]);
    until(|| presence(&rig).beats.last().unwrap()["track"].is_null()).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn music_that_is_sent_plays_on_until_the_other_device_has_it() {
    let rig = desk_with(Tuning {
        respond: Duration::from_millis(400),
        ..TUNING
    })
    .await;
    joins(&rig, KITCHEN).await;
    plays(&rig, "a").await;
    let send = json!({ "to": "kitchen" });
    assert_eq!(
        rig.code("devices.send", send.clone()).await,
        "device_offline"
    );
    assert_eq!(heard(&rig).await, 1);
    presence(&rig).answers.insert(KITCHEN.into(), "playing");
    rig.ok("devices.send", send).await;
    assert!(silent(&rig).await);
}

/// A device plays before the server has its queue write, and until then the
/// server's events name the old one.
#[tokio::test(flavor = "multi_thread")]
async fn after_a_send_the_new_device_is_shown_at_once() {
    for (answer, state) in [("playing", "playing"), ("blocked", "paused")] {
        let rig = desk().await;
        joins(&rig, KITCHEN).await;
        joins(&rig, PHONE).await;
        for device in [KITCHEN, PHONE] {
            presence(&rig).answers.insert(device.into(), answer);
        }
        plays(&rig, "a").await;
        let mut events = rig.client().await;
        events.subscribe(&["track"]).await;
        rig.ok("devices.send", json!({ "to": "kitchen" })).await;
        assert_eq!(status(&rig).await, format!("Kitchen 1 {state}"));
        assert_eq!(events.next("track").await["reason"], "transfer");
        // an event that still names this terminal changes nothing
        presence(&rig).tell_devices();
        let names = async || rig.ok("status", json!({})).await["device"]["name"].clone();
        for _ in 0..30 {
            assert_eq!(names().await, "Kitchen");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        presence(&rig).writes_as(KITCHEN, "play", &[1, 2, 3], 0);
        // between two others
        rig.ok("devices.send", json!({ "to": "phone" })).await;
        assert_eq!(status(&rig).await, format!("Phone 1 {state}"));
        // a play elsewhere counts at once
        kitchen_plays(&rig, &[4, 5], 0);
        shows(&rig, "Kitchen 4 playing").await;
    }
}

/// It started, and never wrote the queue: the server's word counts again.
#[tokio::test(flavor = "multi_thread")]
async fn a_send_that_the_server_never_hears_of_is_not_shown_for_good() {
    let rig = desk().await;
    joins(&rig, KITCHEN).await;
    presence(&rig).answers.insert(KITCHEN.into(), "playing");
    plays(&rig, "a").await;
    rig.ok("devices.send", json!({ "to": "kitchen" })).await;
    assert_eq!(status(&rig).await, "Kitchen 1 playing");
    rig.clock.advance(Duration::from_secs(11));
    presence(&rig).browser(KITCHEN, None, false, 0);
    shows(&rig, "Desk 1 paused").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn here_brings_the_music_to_this_terminal() {
    let rig = desk().await;
    assert_eq!(rig.code("devices.here", json!({})).await, "not_found");
    kitchen_plays(&rig, &[1, 2, 3], 1);
    presence(&rig).browser(KITCHEN, Some((2, 1)), false, 60_000);
    shows(&rig, "Kitchen 2 paused").await;
    rig.ok("devices.here", json!({})).await;
    owns(&rig, DESK).await;
    let write = presence(&rig).writes[0].clone();
    assert_eq!(
        (
            &write["mode"],
            &write["deviceId"],
            &write["index"],
            &write["positionMs"]
        ),
        (&json!("play"), &json!(DESK), &json!(1), &json!(60_000))
    );
    assert_eq!(heard(&rig).await, 2);
    assert_eq!(status(&rig).await, "Desk 2 playing");
}

#[tokio::test(flavor = "multi_thread")]
async fn when_the_device_that_played_is_gone_play_goes_on_here() {
    let rig = desk().await;
    kitchen_plays(&rig, &[1, 2, 3], 1);
    presence(&rig).browser(KITCHEN, Some((2, 1)), false, 60_000);
    shows(&rig, "Kitchen 2 paused").await;
    presence(&rig).offline(KITCHEN);
    shows(&rig, "Desk 2 paused").await;
    assert_eq!(rig.code("pause", json!({})).await, "not_found");
    let seek = json!({ "to": { "abs": 1 } });
    assert_eq!(rig.code("seek", seek).await, "not_found");
    rig.ok("play", json!({})).await;
    assert!(rig.now().await.starts_with("1 playing 60"));
    assert_eq!(heard(&rig).await, 2);
    owns(&rig, DESK).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_handoff_that_the_server_cannot_do_changes_nothing() {
    let rig = desk().await;
    joins(&rig, KITCHEN).await;
    plays(&rig, "b").await;
    presence(&rig).handoff_fails = true;
    let play = json!({ "item": item("album", "a"), "on": "kitchen" });
    assert_eq!(rig.code("play", play).await, "server");
    assert_eq!(kept(&rig), format!("{DESK} [4, 5]"));
    assert_eq!(heard(&rig).await, 4);
}

/// The server looks every album up first.
#[tokio::test(flavor = "multi_thread")]
async fn a_handoff_may_take_longer_than_other_calls() {
    let rig = desk_with(Tuning {
        call: Duration::from_millis(300),
        ..TUNING
    })
    .await;
    joins(&rig, KITCHEN).await;
    presence(&rig).answers.insert(KITCHEN.into(), "playing");
    presence(&rig).hold_handoffs = true;
    let play = rig.call(
        "play",
        json!({ "item": item("album", "a"), "on": "kitchen" }),
    );
    let server = async {
        until(|| !presence(&rig).handoffs.is_empty()).await;
        tokio::time::sleep(Duration::from_millis(600)).await;
        presence(&rig).hold_handoffs = false;
    };
    let (played, ()) = tokio::join!(play, server);
    assert_eq!(played.unwrap()["device"]["name"], "Kitchen");
}
