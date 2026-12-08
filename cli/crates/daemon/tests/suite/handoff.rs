//! Commands from other devices, and the queue being handed to this one.

use std::sync::atomic::Ordering;

use serde_json::{Value, json};

use crate::rig::{item, until};
use crate::*;

fn press(rig: &Rig, action: &str) {
    presence(rig).command(DESK, action, Value::Null, Value::Null);
}

/// Waits until the queue was asked for `n` times.
async fn reads(rig: &Rig, n: usize) {
    until(|| presence(rig).reads >= n).await;
}

/// The stream is read in order: once this volume is here, so is all before it.
async fn caught_up(rig: &Rig, volume: u64) {
    let value = json!(volume as f64 / 100.0);
    presence(rig).command(DESK, "volume", value, Value::Null);
    for _ in 0..2000 {
        if rig.ok("status", json!({})).await["volume"] == volume {
            return;
        }
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    panic!("the volume waits");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_transfer_plays_here_at_its_entry_and_place() {
    let rig = desk().await;
    // the server's own: it names this device already
    presence(&rig).hand(DESK, &[1, 2, 3], 1, 60_000);
    shows(&rig, "Desk 2 playing").await;
    assert!(rig.now().await.starts_with("1 playing 60"));
    assert_eq!(heard(&rig).await, 2);
    assert!(!modes(&rig).contains(&"play".to_string()), "claims nothing");
    let play = rig.call("queue.add", json!({ "item": item("album", "b") }));
    play.await.unwrap();
    // from another device: this one says that it plays now
    kitchen_plays(&rig, &[4, 5], 0);
    shows(&rig, "Kitchen 4 playing").await;
    presence(&rig).command(DESK, "transfer", json!(30), json!(1));
    shows(&rig, "Desk 5 playing").await;
    assert!(rig.now().await.starts_with("1 playing 30"));
    owns(&rig, DESK).await;
    assert!(modes(&rig).contains(&"play".to_string()));
}

#[tokio::test(flavor = "multi_thread")]
async fn other_commands_act_only_while_this_device_plays() {
    let rig = desk().await;
    plays(&rig, "a").await;
    press(&rig, "next");
    shows(&rig, "Desk 2 playing").await;
    presence(&rig).command(DESK, "seek", json!(90), Value::Null);
    presence(&rig).command(DESK, "volume", json!(0.7), Value::Null);
    presence(&rig).command(DESK, "pause", Value::Null, Value::Null);
    shows(&rig, "Desk 2 paused").await;
    let status_now = rig.ok("status", json!({})).await;
    assert_eq!(
        (&status_now["position_ms"], &status_now["volume"]),
        (&json!(90_000), &json!(70))
    );
    // kept for the next daemon too
    let kept = || std::fs::read_to_string(&rig.paths.volume).unwrap_or_default();
    until(|| kept() == "70\n").await;
    presence(&rig).command(DESK, "index", Value::Null, json!(0));
    shows(&rig, "Desk 1 playing").await;
    kitchen_plays(&rig, &[4, 5], 0);
    shows(&rig, "Kitchen 4 playing").await;
    for action in ["play", "next"] {
        press(&rig, action);
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(status(&rig).await, "Kitchen 4 playing");
    assert!(silent(&rig).await);
}

/// Unlike `play`, it waits for the output: the other device plays on until
/// there is one.
#[tokio::test(flavor = "multi_thread")]
async fn here_moves_nothing_to_an_output_that_fails_late() {
    let rig = desk().await;
    kitchen_plays(&rig, &[4, 5], 0);
    shows(&rig, "Kitchen 4 playing").await;
    rig.sound.slow_ms.store(400, Ordering::Release);
    rig.sound.refuses.store(true, Ordering::Release);
    assert_eq!(rig.code("devices.here", json!({})).await, "output_lost");
    assert_eq!(status(&rig).await, "Kitchen 4 playing");
    assert!(!modes(&rig).contains(&"play".to_string()));
}

#[tokio::test(flavor = "multi_thread")]
async fn of_two_handoffs_only_the_newest_loads() {
    let rig = desk().await;
    let before = presence(&rig).reads;
    presence(&rig).hold_reads = 1;
    presence(&rig).hand(DESK, &[1, 2], 0, 0);
    reads(&rig, before + 1).await;
    // the first read has the old queue, and answers last
    presence(&rig).hand(DESK, &[4, 5], 1, 0);
    reads(&rig, before + 2).await;
    presence(&rig).hold_reads = 0;
    shows(&rig, "Desk 5 playing").await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(queue(&rig).await.0, "4 [5]");
}

#[tokio::test(flavor = "multi_thread")]
async fn keys_wait_for_the_queue_and_then_run_in_order() {
    let rig = desk().await;
    plays(&rig, "b").await;
    let before = presence(&rig).reads;
    presence(&rig).hold_reads = 1;
    presence(&rig).hand(DESK, &[1, 2, 3], 0, 0);
    for action in ["next", "next", "previous"] {
        press(&rig, action);
    }
    // the volume does not wait
    caught_up(&rig, 40).await;
    reads(&rig, before + 1).await;
    assert_eq!(status(&rig).await, "Desk 4 playing");
    // Pause stops what still plays here, and what comes too
    press(&rig, "pause");
    caught_up(&rig, 41).await;
    assert_eq!(status(&rig).await, "Desk 4 paused");
    presence(&rig).hold_reads = 0;
    shows(&rig, "Desk 2 paused").await;
    assert!(silent(&rig).await);
    press(&rig, "next");
    shows(&rig, "Desk 3 playing").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_newer_handoff_drops_the_keys_of_the_older_one_and_keeps_the_volume() {
    let rig = desk().await;
    presence(&rig).hold_reads = 1;
    presence(&rig).hand(DESK, &[1, 2], 0, 0);
    press(&rig, "next");
    press(&rig, "pause");
    caught_up(&rig, 40).await;
    presence(&rig).hand(DESK, &[4, 5], 0, 0);
    presence(&rig).hold_reads = 0;
    shows(&rig, "Desk 4 playing").await;
    assert_eq!(rig.ok("status", json!({})).await["volume"], 40);
}

#[tokio::test(flavor = "multi_thread")]
async fn keys_for_a_handoff_that_came_to_nothing_start_no_old_queue() {
    let rig = desk().await;
    plays(&rig, "b").await;
    rig.ok("pause", json!({})).await;
    let before = presence(&rig).reads;
    presence(&rig).hold_reads = 1;
    presence(&rig).hand(DESK, &[1, 2], 0, 0);
    press(&rig, "play");
    reads(&rig, before + 1).await;
    // another device plays by the time it is read
    kitchen_plays(&rig, &[3], 0);
    press(&rig, "play");
    presence(&rig).hold_reads = 0;
    shows(&rig, "Kitchen 3 playing").await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(status(&rig).await, "Kitchen 3 playing");
    assert!(silent(&rig).await);
    assert_eq!(presence(&rig).queue.as_ref().unwrap().device, KITCHEN);
}

/// Also when the read already shows the play's newer revision.
#[tokio::test(flavor = "multi_thread")]
async fn a_play_pressed_here_ends_the_handoff_being_read() {
    for known in [false, true] {
        let rig = desk().await;
        plays(&rig, "b").await;
        let before = presence(&rig).reads;
        presence(&rig).hold_reads = 1;
        presence(&rig).hand(DESK, &[1, 2, 3], 0, 0);
        press(&rig, "next");
        press(&rig, "pause");
        caught_up(&rig, 40).await;
        reads(&rig, before + 1).await;
        rig.play_album("b").await;
        if known {
            until(|| presence(&rig).queue.as_ref().unwrap().items.len() == 2).await;
        }
        // for the music that plays now
        press(&rig, "next");
        shows(&rig, "Desk 5 playing").await;
        presence(&rig).hold_reads = 0;
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(status(&rig).await, "Desk 5 playing", "{known}");
        assert_eq!(queue(&rig).await.0, "4 [5]");
        assert_eq!(presence(&rig).queue.as_ref().unwrap().items.len(), 2);
    }
}

/// The claim is on its way when the handoff arrives, and the server got the
/// handoff first: the play here is the newer one.
#[tokio::test(flavor = "multi_thread")]
async fn a_handoff_older_than_the_play_here_changes_nothing() {
    let rig = desk().await;
    plays(&rig, "b").await;
    let old = presence(&rig).queue.as_ref().unwrap().revision;
    rig.play_album("a").await;
    until(|| presence(&rig).queue.as_ref().unwrap().items.len() == 3).await;
    rig.hear(500).await;
    presence(&rig).late_transfer(DESK, old);
    caught_up(&rig, 40).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(queue(&rig).await.0, "[1] 2 3");
    let place = rig.ok("status", json!({})).await["position_ms"].clone();
    assert!(
        place.as_u64() >= Some(400),
        "it did not start over: {place}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pause_here_holds_back_a_queue_on_its_way() {
    let rig = desk().await;
    let before = presence(&rig).reads;
    presence(&rig).hold_reads = 1;
    presence(&rig).hand(DESK, &[1, 2], 0, 0);
    reads(&rig, before + 1).await;
    rig.ok("pause", json!({})).await;
    presence(&rig).hold_reads = 0;
    shows(&rig, "Desk 1 paused").await;
    assert!(silent(&rig).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_handed_track_that_left_the_library_gives_way_to_the_next() {
    let rig = desk().await;
    presence(&rig).gone = vec![1, 3];
    presence(&rig).writes_as(KITCHEN, "play", &[1, 2, 3, 4, 5], 2);
    until_queue(&rig, "2 [4] 5").await;
}

/// The play here reaches the server first, then the kitchen's, then a handoff
/// to this device; the answer to the first comes last.
#[tokio::test(flavor = "multi_thread")]
async fn a_handoff_after_a_play_elsewhere_stands() {
    let rig = desk().await;
    presence(&rig).hold_writes = true;
    rig.play_album("b").await;
    owns(&rig, DESK).await;
    kitchen_plays(&rig, &[3], 0);
    presence(&rig).hand(DESK, &[1, 2], 1, 0);
    caught_up(&rig, 40).await;
    presence(&rig).hold_writes = false;
    shows(&rig, "Desk 2 playing").await;
    assert!(!silent(&rig).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_handoff_is_forgotten_when_the_connection_is_given_up() {
    let rig = desk().await;
    let mut events = rig.client().await;
    events.subscribe(&["error"]).await;
    let before = presence(&rig).reads;
    presence(&rig).hold_reads = 1;
    presence(&rig).hand(DESK, &[1, 2], 0, 0);
    reads(&rig, before + 1).await;
    rig.fake.world().proxy_401 = true;
    events.next("error").await;
    rig.fake.world().proxy_401 = false;
    presence(&rig).hold_reads = 0;
    // long afterwards
    rig.ok("volume", json!({ "to": { "abs": 40 } })).await;
    assert_eq!(queue(&rig).await.0, "[1] 2");
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(status(&rig).await, "Desk 1 paused");
}

#[tokio::test(flavor = "multi_thread")]
async fn starting_the_same_track_again_also_ends_the_handoff_being_read() {
    for (cmd, args) in [
        ("queue.jump", json!({ "index": 0 })),
        ("previous", json!({})),
    ] {
        let rig = desk().await;
        plays(&rig, "b").await;
        let before = presence(&rig).reads;
        presence(&rig).hold_reads = 1;
        presence(&rig).hand(DESK, &[1, 2, 3], 0, 0);
        reads(&rig, before + 1).await;
        rig.ok(cmd, args).await;
        presence(&rig).hold_reads = 0;
        until_kept(&rig, &format!("{DESK} [4, 5]")).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(status(&rig).await, "Desk 4 playing", "{cmd}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pause_here_holds_back_a_transfer_from_the_device_that_plays() {
    for args in [json!({}), json!({ "on": "here" })] {
        let rig = desk().await;
        kitchen_plays(&rig, &[1, 2], 0);
        shows(&rig, "Kitchen 1 playing").await;
        let before = presence(&rig).reads;
        presence(&rig).hold_reads = 1;
        presence(&rig).command(DESK, "transfer", json!(0), json!(1));
        reads(&rig, before + 1).await;
        rig.ok("pause", args).await;
        presence(&rig).hold_reads = 0;
        shows(&rig, "Desk 2 paused").await;
        assert!(silent(&rig).await);
    }
}
