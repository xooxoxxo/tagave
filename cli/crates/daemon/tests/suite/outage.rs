//! Calls that fail, and what other devices did meanwhile.

use std::time::Duration;

use serde_json::json;
use tagave_daemon::Tuning;

use crate::fake::presence::Writes;
use crate::rig::{TUNING, until};
use crate::*;

/// Long enough to do something between two tries.
const SLOW: Tuning = Tuning {
    reconnect: Duration::from_millis(400),
    ..TUNING
};

/// How often a queue write was tried.
fn tries(rig: &Rig) -> usize {
    let presence = presence(rig);
    let tried = presence.tried.iter();
    tried.filter(|(call, _)| call == "PUT queue").count()
}

/// Album `b` starts here, and the server does not get to know.
async fn plays_unheard(rig: &Rig) {
    presence(rig).queue_writes = Writes::Fail;
    let before = tries(rig);
    rig.play_album("b").await;
    until(|| tries(rig) > before).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
}

/// `heard`: the kitchen's play reaches this terminal's stream.
#[tokio::test(flavor = "multi_thread")]
async fn a_play_that_failed_is_not_sent_over_a_newer_one() {
    for (pause, heard) in [(true, true), (true, false), (false, true), (false, false)] {
        let rig = desk_with(SLOW).await;
        plays_unheard(&rig).await;
        if pause {
            rig.ok("pause", json!({})).await;
        }
        presence(&rig).quietly = !heard;
        kitchen_plays(&rig, &[1, 2, 3], 1);
        presence(&rig).quietly = false;
        presence(&rig).queue_writes = Writes::Work;
        shows(&rig, "Kitchen 2 playing").await;
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert_eq!(
            kept(&rig),
            format!("{KITCHEN} [1, 2, 3]"),
            "{pause} {heard}"
        );
        assert!(silent(&rig).await);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_play_that_failed_is_not_sent_over_a_handoff() {
    let rig = desk_with(SLOW).await;
    plays_unheard(&rig).await;
    presence(&rig).hand(DESK, &[1, 2, 3], 1, 0);
    presence(&rig).queue_writes = Writes::Work;
    shows(&rig, "Desk 2 playing").await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(kept(&rig), format!("{DESK} [1, 2, 3]"));
    assert_eq!(status(&rig).await, "Desk 2 playing");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_play_that_failed_is_not_sent_after_a_clear() {
    let rig = desk_with(SLOW).await;
    plays(&rig, "a").await;
    plays_unheard(&rig).await;
    presence(&rig).clear();
    presence(&rig).queue_writes = Writes::Work;
    shows(&rig, "Desk - stopped").await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert!(presence(&rig).queue.is_none());
}

/// The kitchen goes on saving its place: that is no newer play. What another
/// device played before is not either, heard of or not.
#[tokio::test(flavor = "multi_thread")]
async fn a_play_that_failed_still_wins_over_older_ones() {
    for unheard in [false, true] {
        let rig = desk_with(SLOW).await;
        kitchen_plays(&rig, &[1, 2, 3], 1);
        shows(&rig, "Kitchen 2 playing").await;
        assert_eq!(queue(&rig).await.0, "1 [2] 3");
        if unheard {
            presence(&rig).quietly = true;
            presence(&rig).writes_as(KITCHEN, "play", &[3], 0);
            presence(&rig).quietly = false;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        plays_unheard(&rig).await;
        if !unheard {
            presence(&rig).writes_as(KITCHEN, "save", &[1, 2, 3], 2);
        }
        presence(&rig).queue_writes = Writes::Work;
        until_kept(&rig, &format!("{DESK} [4, 5]")).await;
        assert_eq!(heard(&rig).await, 4);
    }
}

/// Nobody else has music, so the paused queue is not lost.
#[tokio::test(flavor = "multi_thread")]
async fn a_play_that_failed_and_was_paused_keeps_its_queue() {
    let rig = desk_with(SLOW).await;
    plays(&rig, "a").await;
    plays_unheard(&rig).await;
    rig.ok("pause", json!({})).await;
    presence(&rig).queue_writes = Writes::Work;
    until_kept(&rig, &format!("{DESK} [4, 5]")).await;
    assert_eq!(status(&rig).await, "Desk 4 paused");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_play_whose_answer_got_lost_is_not_sent_again() {
    let rig = desk_with(SLOW).await;
    presence(&rig).queue_writes = Writes::Unanswered;
    rig.play_album("b").await;
    owns(&rig, DESK).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    presence(&rig).queue_writes = Writes::Work;
    until(|| modes(&rig).contains(&"save".to_string())).await;
    assert_eq!(modes(&rig), ["play", "save"]);
    assert_eq!(heard(&rig).await, 4);
}

/// It slept, or its stream was down, while the phone played.
#[tokio::test(flavor = "multi_thread")]
async fn play_on_a_paused_terminal_wins_over_a_play_it_missed() {
    for cmd in ["play", "toggle", "next"] {
        let rig = desk().await;
        plays(&rig, "a").await;
        rig.ok("pause", json!({})).await;
        until(|| presence(&rig).beats.last().unwrap()["playing"] == false).await;
        tokio::time::sleep(Duration::from_millis(150)).await;
        presence(&rig).quietly = true;
        presence(&rig).writes_as(PHONE, "play", &[4, 5], 0);
        presence(&rig).quietly = false;
        rig.ok(cmd, json!({})).await;
        until_kept(&rig, &format!("{DESK} [1, 2, 3]")).await;
        tokio::time::sleep(Duration::from_millis(150)).await;
        let wanted = if cmd == "next" { 2 } else { 1 };
        assert_eq!(heard(&rig).await, wanted, "{cmd}");
        assert_eq!(status(&rig).await, format!("Desk {wanted} playing"));
    }
}

/// tagave restarts behind a proxy that knows no backend for a moment.
#[tokio::test(flavor = "multi_thread")]
async fn a_proxy_s_404_or_403_means_away() {
    for code in [404, 403] {
        let rig = desk().await;
        plays(&rig, "a").await;
        let before = presence(&rig).tried.len();
        presence(&rig).drop_streams();
        presence(&rig).proxy = Some(code);
        until(|| presence(&rig).tried.len() >= before + 4).await;
        // the stream, too
        until(|| presence(&rig).opened.len() >= 2).await;
        presence(&rig).proxy = None;
        until(|| presence(&rig).opened.len() >= 3).await;
        assert_eq!(heard(&rig).await, 1);
        // nobody typed a command
        kitchen_plays(&rig, &[4, 5], 0);
        until(|| presence(&rig).beats.last().unwrap()["track"].is_null()).await;
        assert!(silent(&rig).await, "{code}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn queue_calls_and_heartbeats_back_off_while_the_server_is_away() {
    let rig = desk_with(Tuning {
        reconnect: Duration::from_millis(20),
        ..TUNING
    })
    .await;
    plays(&rig, "a").await;
    until(|| modes(&rig).contains(&"save".to_string())).await;
    let before = presence(&rig).tried.len();
    presence(&rig).proxy = Some(503);
    // a place to save
    rig.ok("pause", json!({})).await;
    let gaps = |call: &str| {
        let presence = presence(&rig);
        let tried = presence.tried[before..].iter();
        let at: Vec<_> = tried
            .filter(|(c, _)| c == call)
            .map(|(_, at)| *at)
            .collect();
        let gaps = at
            .windows(2)
            .map(|pair| (pair[1] - pair[0]).as_millis() as u64);
        gaps.collect::<Vec<_>>()
    };
    for call in ["PUT queue", "PUT device"] {
        until(|| gaps(call).len() >= 7).await;
        for (gap, steps) in gaps(call).iter().zip([1, 2, 4, 8, 16, 30, 30]) {
            let wanted = steps * 20;
            assert!(
                (wanted..wanted + 120).contains(gap),
                "{call} {steps}: {gap} ms"
            );
        }
    }
    // the first one that works brings the other back
    until(|| gaps("PUT queue").len() >= 8).await;
    let (writes, beats) = (modes(&rig).len(), presence(&rig).beats.len());
    presence(&rig).proxy = None;
    until(|| modes(&rig).len() > writes || presence(&rig).beats.len() > beats).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(modes(&rig).len() > writes && presence(&rig).beats.len() > beats);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_connection_that_is_given_up_is_told_once() {
    let fake = fake::Fake::default();
    fake.world().tracks = tracks();
    let rig = terminal(&fake, DESK, "Desk", TUNING).await;
    let mut events = rig.client().await;
    events.subscribe(&["error"]).await;
    let before = presence(&rig).tried.len();
    rig.fake.world().proxy_401 = true;
    assert_eq!(events.next("error").await["code"], "server");
    tokio::time::sleep(Duration::from_millis(400)).await;
    let tried = presence(&rig).tried[before..].to_vec();
    assert_eq!(tried.len(), 1, "{tried:?}");
}

/// Another call hangs, so the play here waits to be sent for over a second.
#[tokio::test(flavor = "multi_thread")]
async fn a_play_that_had_to_wait_is_not_sent_over_a_newer_one() {
    let rig = desk().await;
    plays(&rig, "a").await;
    until(|| modes(&rig).contains(&"save".to_string())).await;
    let writes = modes(&rig).len();
    presence(&rig).hold_writes = true;
    rig.ok("next", json!({})).await;
    until(|| modes(&rig).len() > writes).await;
    rig.play_album("b").await;
    rig.ok("pause", json!({})).await;
    kitchen_plays(&rig, &[1, 2, 3], 1);
    rig.clock.advance(Duration::from_secs(2));
    presence(&rig).hold_writes = false;
    shows(&rig, "Kitchen 2 playing").await;
    assert_eq!(kept(&rig), format!("{KITCHEN} [1, 2, 3]"));
    assert!(!modes(&rig)[writes + 1..].contains(&"play".to_string()));
}

/// The play takes the place of the first queue read.
#[tokio::test(flavor = "multi_thread")]
async fn a_play_before_the_first_read_leaves_the_queue_known() {
    let fake = fake::Fake::default();
    fake.world().tracks = tracks();
    fake.world().presence.hold_reads = 1;
    let rig = Rig::join(fake, &format!("device_id = \"{DESK}\""), TUNING).await;
    until(|| presence(&rig).reads > 0).await;
    rig.play_album("a").await;
    owns(&rig, DESK).await;
    rig.ok("queue.remove", json!({ "indexes": [1] })).await;
    assert_eq!(queue(&rig).await.0, "[1] 3");
}
