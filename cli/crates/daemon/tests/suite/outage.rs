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

/// The last queue write was a while ago.
fn long_ago(rig: &Rig) {
    let mut presence = presence(rig);
    presence.queue.as_mut().unwrap().updated -= Duration::from_secs(5);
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
            long_ago(&rig);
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

/// After a wake the first read is slow, and the phone goes on saving its place.
#[tokio::test(flavor = "multi_thread")]
async fn play_after_a_wake_keeps_the_music_when_the_read_is_slow() {
    let rig = desk().await;
    plays(&rig, "a").await;
    rig.ok("pause", json!({})).await;
    until(|| presence(&rig).beats.last().unwrap()["playing"] == false).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    presence(&rig).quietly = true;
    presence(&rig).writes_as(PHONE, "play", &[4, 5], 0);
    presence(&rig).hold_reads = 1;
    let reads = presence(&rig).reads;
    // just before the read gets there
    presence(&rig).writes_as(PHONE, "save", &[4, 5], 0);
    rig.ok("play", json!({})).await;
    until(|| presence(&rig).reads > reads).await;
    rig.clock.advance(Duration::from_secs(3));
    presence(&rig).quietly = false;
    presence(&rig).hold_reads = 0;
    until_kept(&rig, &format!("{DESK} [1, 2, 3]")).await;
    assert_eq!(heard(&rig).await, 1);
    assert_eq!(status(&rig).await, "Desk 1 playing");
}

/// The first one's answer comes after the second was asked for.
#[tokio::test(flavor = "multi_thread")]
async fn the_second_of_two_albums_wins_when_only_the_first_got_through() {
    let rig = desk_with(SLOW).await;
    presence(&rig).hold_writes = true;
    rig.play_album("a").await;
    owns(&rig, DESK).await;
    // it got there late: its age does not tell
    presence(&rig).queue.as_mut().unwrap().updated += Duration::from_secs(5);
    rig.play_album("b").await;
    presence(&rig).queue_writes = Writes::Fail;
    let before = tries(&rig);
    presence(&rig).hold_writes = false;
    until(|| tries(&rig) > before).await;
    presence(&rig).queue_writes = Writes::Work;
    until_kept(&rig, &format!("{DESK} [4, 5]")).await;
    assert_eq!(heard(&rig).await, 4);
}

/// Both would play until the next try.
#[tokio::test(flavor = "multi_thread")]
async fn a_failed_play_gives_way_at_once_to_one_that_was_heard() {
    let rig = desk_with(Tuning {
        call: Duration::from_millis(500),
        reconnect: Duration::from_secs(20),
        ..TUNING
    })
    .await;
    presence(&rig).hold_writes = true;
    rig.play_album("b").await;
    owns(&rig, DESK).await;
    kitchen_plays(&rig, &[1, 2, 3], 1);
    let gives_way = shows(&rig, "Kitchen 2 playing");
    let gives_way = tokio::time::timeout(Duration::from_secs(5), gives_way).await;
    presence(&rig).hold_writes = false;
    gives_way.expect("not after the back-off");
    assert!(silent(&rig).await);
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

/// The lid closes while this terminal plays, and the kitchen takes the queue.
/// The stream still looks open after the wake, and tells nothing.
#[tokio::test(flavor = "multi_thread")]
async fn after_a_sleep_the_queue_is_read_and_the_stream_made_again() {
    let rig = desk().await;
    plays(&rig, "a").await;
    until(|| modes(&rig).contains(&"save".to_string())).await;
    let opened = presence(&rig).opened.len();
    presence(&rig).quietly = true;
    presence(&rig).writes_as(KITCHEN, "play", &[4, 5], 0);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(status(&rig).await, "Desk 1 playing");
    assert_eq!(presence(&rig).opened.len(), opened);
    rig.clock.sleep(Duration::from_secs(60));
    // a save would find out after 10 s
    let quiet = async {
        while status(&rig).await != "Desk 4 paused" || presence(&rig).opened.len() == opened {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    let quiet = tokio::time::timeout(Duration::from_secs(5), quiet).await;
    quiet.expect("it goes quiet");
    assert!(silent(&rig).await);
}

/// So a screen that showed the outage knows that it is over.
#[tokio::test(flavor = "multi_thread")]
async fn the_first_contact_is_told() {
    let fake = fake::Fake::default();
    fake.world().presence.away = true;
    let rig = Rig::join(fake, "", TUNING).await;
    let mut events = rig.client().await;
    events.subscribe(&["devices"]).await;
    assert_eq!(rig.code("devices.list", json!({})).await, "server");
    rig.fake.world().presence.away = false;
    let devices = events.next("devices").await;
    assert_eq!(devices["devices"][0]["here"], true);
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

/// The server does not take this device's state, such as its name.
#[tokio::test(flavor = "multi_thread")]
async fn a_refused_heartbeat_is_told_once() {
    let rig = desk().await;
    let mut events = rig.client().await;
    events.subscribe(&["error"]).await;
    for _ in 0..2 {
        presence(&rig).proxy = Some(400);
        assert_eq!(events.next("error").await["code"], "server");
        let more = tokio::time::timeout(Duration::from_millis(700), events.next("error"));
        assert!(more.await.is_err());
        // it is told again once one got through
        let beats = presence(&rig).beats.len();
        presence(&rig).proxy = None;
        until(|| presence(&rig).beats.len() > beats + 1).await;
    }
}

/// A screen asks for the lists again and again. Only a person's command tries
/// a connection that was refused once more.
#[tokio::test(flavor = "multi_thread")]
async fn looking_does_not_try_a_refused_connection_again() {
    let rig = desk().await;
    let mut events = rig.client().await;
    events.subscribe(&["error"]).await;
    rig.fake.world().proxy_401 = true;
    events.next("error").await;
    let before = presence(&rig).tried.len();
    for _ in 0..3 {
        assert_eq!(rig.code("devices.list", json!({})).await, "server");
        rig.ok("queue.list", json!({})).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let tried = presence(&rig).tried[before..].to_vec();
    assert!(tried.is_empty(), "{tried:?}");
    rig.fake.world().proxy_401 = false;
    assert_eq!(rig.code("devices.list", json!({})).await, "server");
    rig.play_album("a").await;
    rig.ok("devices.list", json!({})).await;
}

/// Another call hangs, so the play here waits to be sent for over 5 s.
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
    rig.clock.advance(Duration::from_secs(6));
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

/// Only how long ago things happened counts, not what the clocks say.
#[tokio::test(flavor = "multi_thread")]
async fn a_wrong_clock_does_not_decide_which_play_is_newer() {
    for clock_off in [-600, 600] {
        for newer in [false, true] {
            let rig = desk_with(SLOW).await;
            presence(&rig).clock_off = clock_off;
            let kitchen = || {
                presence(&rig).quietly = true;
                presence(&rig).writes_as(KITCHEN, "play", &[3], 0);
                presence(&rig).quietly = false;
            };
            if !newer {
                kitchen();
                long_ago(&rig);
            }
            plays_unheard(&rig).await;
            if newer {
                kitchen();
            }
            presence(&rig).queue_writes = Writes::Work;
            let before = presence(&rig).reads;
            until(|| presence(&rig).reads > before).await;
            tokio::time::sleep(Duration::from_millis(200)).await;
            let wanted = if newer {
                "kitchen-1 [3]"
            } else {
                "desk-0001 [4, 5]"
            };
            assert_eq!(kept(&rig), wanted, "{clock_off}");
            assert_eq!(silent(&rig).await, newer);
        }
    }
}

/// The kitchen's play was heard while the one here waited.
#[tokio::test(flavor = "multi_thread")]
async fn a_play_that_had_to_wait_gives_way_to_one_that_was_heard() {
    let rig = desk().await;
    plays(&rig, "a").await;
    until(|| modes(&rig).contains(&"save".to_string())).await;
    let writes = modes(&rig).len();
    presence(&rig).hold_writes = true;
    rig.ok("next", json!({})).await;
    until(|| modes(&rig).len() > writes).await;
    rig.play_album("b").await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    kitchen_plays(&rig, &[1, 2, 3], 1);
    tokio::time::sleep(Duration::from_millis(100)).await;
    rig.clock.advance(Duration::from_secs(6));
    presence(&rig).hold_writes = false;
    shows(&rig, "Kitchen 2 playing").await;
    assert_eq!(kept(&rig), format!("{KITCHEN} [1, 2, 3]"));
}

/// Heard of or not, an edit is no play.
#[tokio::test(flavor = "multi_thread")]
async fn a_play_that_failed_wins_over_an_edit_of_the_old_queue() {
    for (holder, heard) in [
        (KITCHEN, true),
        (KITCHEN, false),
        (DESK, true),
        (DESK, false),
    ] {
        let rig = desk_with(SLOW).await;
        if holder == DESK {
            plays(&rig, "a").await;
            until(|| modes(&rig).contains(&"save".to_string())).await;
        } else {
            kitchen_plays(&rig, &[1, 2, 3], 1);
            shows(&rig, "Kitchen 2 playing").await;
            assert_eq!(queue(&rig).await.0, "1 [2] 3");
        }
        plays_unheard(&rig).await;
        presence(&rig).quietly = !heard;
        presence(&rig).edits(&[1, 2, 3, 5]);
        presence(&rig).quietly = false;
        presence(&rig).queue_writes = Writes::Work;
        until_kept(&rig, &format!("{DESK} [4, 5]")).await;
        assert_eq!(crate::heard(&rig).await, 4, "{holder} {heard}");
    }
}

/// The phone added a track while this terminal was paused.
#[tokio::test(flavor = "multi_thread")]
async fn play_from_paused_keeps_what_another_device_added() {
    for heard in [false, true] {
        let rig = desk().await;
        plays(&rig, "a").await;
        rig.ok("pause", json!({})).await;
        until(|| presence(&rig).beats.last().unwrap()["playing"] == false).await;
        tokio::time::sleep(Duration::from_millis(150)).await;
        let reads = presence(&rig).reads;
        presence(&rig).hold_reads = 1;
        presence(&rig).quietly = !heard;
        presence(&rig).edits(&[1, 2, 3, 4]);
        presence(&rig).quietly = false;
        if heard {
            until(|| presence(&rig).reads > reads).await;
        }
        rig.ok("play", json!({})).await;
        // it does not wait for the queue
        assert_eq!(crate::heard(&rig).await, 1);
        presence(&rig).hold_reads = 0;
        until_queue(&rig, "[1] 2 3 4").await;
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(kept(&rig), format!("{DESK} [1, 2, 3, 4]"), "{heard}");
        assert_eq!(status(&rig).await, "Desk 1 playing");
        assert_eq!(modes(&rig).iter().filter(|mode| *mode == "play").count(), 1);
    }
}

/// The same, with the queue read failing first.
#[tokio::test(flavor = "multi_thread")]
async fn play_from_paused_during_an_outage_keeps_what_was_added() {
    let rig = desk_with(SLOW).await;
    plays(&rig, "a").await;
    rig.ok("pause", json!({})).await;
    until(|| presence(&rig).beats.last().unwrap()["playing"] == false).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    presence(&rig).proxy = Some(503);
    rig.ok("play", json!({})).await;
    presence(&rig).quietly = true;
    presence(&rig).edits(&[1, 2, 3, 4]);
    presence(&rig).quietly = false;
    tokio::time::sleep(Duration::from_millis(100)).await;
    presence(&rig).proxy = None;
    until_queue(&rig, "[1] 2 3 4").await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(kept(&rig), format!("{DESK} [1, 2, 3, 4]"));
    assert_eq!(status(&rig).await, "Desk 1 playing");
}

/// A play in the kitchen while the queue is read is newer than the one here.
#[tokio::test(flavor = "multi_thread")]
async fn a_play_elsewhere_wins_over_one_whose_queue_is_being_read() {
    let rig = desk().await;
    plays(&rig, "a").await;
    rig.ok("pause", json!({})).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    let reads = presence(&rig).reads;
    presence(&rig).hold_reads = 1;
    rig.ok("play", json!({})).await;
    until(|| presence(&rig).reads > reads).await;
    kitchen_plays(&rig, &[4, 5], 0);
    presence(&rig).hold_reads = 0;
    shows(&rig, "Kitchen 4 playing").await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(kept(&rig), format!("{KITCHEN} [4, 5]"));
}

/// Real waits: 1 s and 2 s are the stream's own. Several at once, because the
/// order in which the daemon looks at things differs.
#[tokio::test(flavor = "multi_thread")]
async fn a_stream_that_ends_after_its_hello_still_waits() {
    let gap = || async {
        let fake = fake::Fake::default();
        fake.world().tracks = tracks();
        fake.world().presence.short_streams = true;
        let rig = Rig::join(fake, &format!("device_id = \"{DESK}\""), TUNING).await;
        until(|| presence(&rig).opened.len() >= 3).await;
        let opened = presence(&rig).opened.clone();
        opened[2] - opened[1]
    };
    let gaps = tokio::join!(gap(), gap(), gap(), gap(), gap(), gap());
    for gap in [gaps.0, gaps.1, gaps.2, gaps.3, gaps.4, gaps.5] {
        assert!(gap >= Duration::from_millis(1950), "{gap:?}");
    }
}

/// The kitchen started another queue and went away. Real wait: the read takes
/// longer than the 3 s that other commands wait.
#[tokio::test(flavor = "multi_thread")]
async fn play_waits_for_a_newer_queue_that_is_not_read_yet() {
    let case = |cmd, wanted| async move {
        let rig = desk().await;
        kitchen_moved_on(&rig).await;
        let play = rig.ok(cmd, json!({}));
        let server = async {
            tokio::time::sleep(Duration::from_millis(3500)).await;
            presence(&rig).hold_reads = 0;
        };
        tokio::join!(play, server);
        assert_eq!(heard(&rig).await, wanted, "{cmd}");
        until_kept(&rig, &format!("{DESK} [4, 5]")).await;
    };
    tokio::join!(
        case("play", 4),
        case("toggle", 4),
        case("next", 5),
        case("devices.here", 4)
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn play_fails_when_a_newer_queue_cannot_be_read() {
    let rig = desk_with(Tuning {
        lookup: Duration::from_millis(400),
        ..TUNING
    })
    .await;
    kitchen_moved_on(&rig).await;
    assert_eq!(rig.code("play", json!({})).await, "server");
    assert_eq!(kept(&rig), format!("{KITCHEN} [4, 5]"));
    assert!(silent(&rig).await);
    presence(&rig).hold_reads = 0;
}

/// It plays a queue that this terminal knows of and cannot read, and is gone.
async fn kitchen_moved_on(rig: &Rig) {
    kitchen_plays(rig, &[1, 2], 0);
    shows(rig, "Kitchen 1 playing").await;
    assert_eq!(queue(rig).await.0, "[1] 2");
    let reads = presence(rig).reads;
    presence(rig).hold_reads = 1;
    presence(rig).writes_as(KITCHEN, "play", &[4, 5], 0);
    until(|| presence(rig).reads > reads).await;
    presence(rig).offline(KITCHEN);
    shows(rig, "Desk 1 paused").await;
}

/// The devices are known, so `devices.list` answers: it says that they are
/// from before, and so does an event, until the server is back.
#[tokio::test(flavor = "multi_thread")]
async fn a_later_outage_is_told() {
    let rig = Rig::join(fake::Fake::default(), "", TUNING).await;
    let list = rig.ok("devices.list", json!({})).await;
    assert_eq!(list.get("away"), None);
    let mut events = rig.client().await;
    events.subscribe(&["devices"]).await;
    rig.fake.world().presence.away = true;
    while events.next("devices").await["away"].is_null() {}
    let list = rig.ok("devices.list", json!({})).await;
    assert!(list["away"].is_string(), "{list}");
    assert_eq!(list["devices"][0]["here"], true);
    rig.fake.world().presence.away = false;
    while !events.next("devices").await["away"].is_null() {}
    let list = rig.ok("devices.list", json!({})).await;
    assert_eq!(list.get("away"), None);
}
