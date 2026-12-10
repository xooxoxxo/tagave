//! Play on a paused terminal that has the queue: the sound starts, and the
//! queue is read before anything is written. What each claim decides is tested
//! in player/claim.rs; this is about the order of calls.

use std::time::Duration;

use serde_json::json;
use tagave_daemon::Tuning;

use crate::fake::presence::Writes;
use crate::rig::{TUNING, until};
use crate::*;

/// Album `a`, paused, with nothing left to save.
async fn paused(tuning: Tuning) -> Rig {
    let rig = desk_with(tuning).await;
    plays(&rig, "a").await;
    rig.ok("pause", json!({})).await;
    until(|| presence(&rig).beats.last().unwrap()["playing"] == false).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    rig
}

/// Plays, and the read of the queue does not end.
async fn plays_unread(rig: &Rig) {
    let reads = presence(rig).reads;
    presence(rig).hold_reads = 1;
    rig.ok("play", json!({})).await;
    until(|| presence(rig).reads > reads).await;
}

fn unheard(rig: &Rig, tracks: &[u32]) {
    presence(rig).quietly = true;
    presence(rig).writes_as(KITCHEN, "play", tracks, 0);
    presence(rig).quietly = false;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_clear_during_the_read_stands() {
    let rig = paused(TUNING).await;
    plays_unread(&rig).await;
    presence(&rig).clear();
    tokio::time::sleep(Duration::from_millis(50)).await;
    presence(&rig).hold_reads = 0;
    shows(&rig, "Desk - stopped").await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(presence(&rig).queue.is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_read_does_not_wait_for_an_old_failure() {
    let rig = paused(Tuning {
        reconnect: Duration::from_secs(20),
        ..TUNING
    })
    .await;
    presence(&rig).queue_writes = Writes::Fail;
    rig.ok("seek", json!({ "to": { "abs": 5000 } })).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    presence(&rig).queue_writes = Writes::Work;
    let reads = presence(&rig).reads;
    rig.ok("play", json!({})).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(presence(&rig).reads > reads);
}

/// Another call hung, or the machine slept: the kitchen's play is newer.
#[tokio::test(flavor = "multi_thread")]
async fn a_read_that_comes_late_goes_by_age() {
    let rig = paused(TUNING).await;
    let writes = modes(&rig).len();
    presence(&rig).hold_writes = true;
    rig.ok("seek", json!({ "to": { "abs": 5000 } })).await;
    until(|| modes(&rig).len() > writes).await;
    rig.ok("play", json!({})).await;
    unheard(&rig, &[4, 5]);
    rig.clock.advance(Duration::from_secs(6));
    presence(&rig).hold_writes = false;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(kept(&rig), format!("{KITCHEN} [4, 5]"));
    assert!(silent(&rig).await);
}

/// The kitchen played unnoticed before, and sends its music here now.
#[tokio::test(flavor = "multi_thread")]
async fn a_transfer_during_the_read_brings_its_own_queue() {
    let rig = paused(TUNING).await;
    unheard(&rig, &[4, 5]);
    plays_unread(&rig).await;
    presence(&rig).command(DESK, "transfer", json!(0), json!(1));
    tokio::time::sleep(Duration::from_millis(50)).await;
    presence(&rig).hold_reads = 0;
    shows(&rig, "Desk 5 playing").await;
    until_kept(&rig, &format!("{DESK} [4, 5]")).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_late_event_about_an_older_play_stops_nothing() {
    let rig = paused(TUNING).await;
    unheard(&rig, &[4, 5]);
    let mut world = presence(&rig);
    world.queue.as_mut().unwrap().updated -= Duration::from_secs(5);
    drop(world);
    plays_unread(&rig).await;
    presence(&rig).tell_late();
    tokio::time::sleep(Duration::from_millis(50)).await;
    presence(&rig).hold_reads = 0;
    until_kept(&rig, &format!("{DESK} [1, 2, 3]")).await;
    assert_eq!(heard(&rig).await, 1);
}

/// The phone took out the track that was paused here. Its edit is kept, and
/// the music goes on with the next track.
#[tokio::test(flavor = "multi_thread")]
async fn an_edit_that_took_out_the_track_is_kept() {
    let rig = paused(TUNING).await;
    presence(&rig).quietly = true;
    presence(&rig).edits(&[2, 3, 4]);
    presence(&rig).quietly = false;
    rig.ok("play", json!({})).await;
    shows(&rig, "Desk 2 playing").await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(kept(&rig), format!("{DESK} [2, 3, 4]"));
    assert_eq!(heard(&rig).await, 2);
}

/// Two devices do not play on until the queue can be read again.
#[tokio::test(flavor = "multi_thread")]
async fn a_play_heard_while_reads_fail_takes_the_music() {
    let rig = paused(Tuning {
        reconnect: Duration::from_secs(20),
        ..TUNING
    })
    .await;
    presence(&rig).proxy = Some(503);
    rig.ok("play", json!({})).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(heard(&rig).await, 1);
    kitchen_plays(&rig, &[4, 5], 0);
    shows(&rig, "Kitchen 4 playing").await;
    assert!(silent(&rig).await);
}
