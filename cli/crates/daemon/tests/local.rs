//! The daemon end to end: the real socket, engine and decoders, a fake tagave
//! server and an offline output. Audio time passes only when a test renders,
//! and only once the player is ready for it, so a slow machine changes nothing.

#[path = "suite/covers.rs"]
mod covers;
// tests/devices.rs uses the rest of it
#[allow(dead_code)]
mod fake;
#[path = "suite/length.rs"]
mod length;
#[path = "suite/names.rs"]
mod names;
#[path = "suite/network.rs"]
mod network;
#[path = "suite/plays.rs"]
mod plays;
#[path = "suite/queue.rs"]
mod queue;
#[allow(dead_code)]
mod rig;
#[path = "suite/socket.rs"]
mod socket;

use std::sync::atomic::Ordering;
use std::time::Duration;

use rig::{RATE, Rig, item, track, wav_of};
use serde_json::json;

/// Right channel: which track a frame comes from.
fn track_of(frame: (f32, f32)) -> i32 {
    (frame.1 * 32768.0 / 100.0).round() as i32
}

/// Left channel: the frame's number in its track.
fn count(frame: (f32, f32)) -> i32 {
    (frame.0 * 32768.0).round() as i32
}

#[tokio::test(flavor = "multi_thread")]
async fn an_album_plays_without_a_gap() {
    let rig = Rig::new(vec![track(1, "a", 1, 1500), track(2, "a", 2, 1500)]).await;
    let mut events = rig.client().await;
    events.subscribe(&["track", "state"]).await;
    let played = rig.play_album("a").await;
    assert_eq!(
        played["queued"],
        json!({"tracks": 2, "total": 2, "truncated": false})
    );
    assert!(!played["device"]["name"].as_str().unwrap().is_empty());
    let first = events.next("track").await;
    assert_eq!(
        (&first["index"], &first["reason"]),
        (&json!(0), &json!("play"))
    );
    assert_eq!(events.next("state").await["state"], "playing");

    let heard = rig.hear(3500).await;
    let second = events.next("track").await;
    assert_eq!(
        (&second["index"], &second["reason"]),
        (&json!(1), &json!("ended"))
    );
    let start = heard.iter().position(|f| track_of(*f) == 1).unwrap();
    let join = heard.iter().position(|f| track_of(*f) == 2).unwrap();
    assert_eq!(count(heard[join - 1]), 11_999, "the last frame of track 1");
    assert_eq!(count(heard[join]), 0, "the first frame of track 2");
    // the 10 ms ramp hides the first frames of track 1
    assert!(join - start > 11_900);
    let rest: Vec<i32> = heard[join..join + 12_000]
        .iter()
        .map(|f| count(*f))
        .collect();
    assert_eq!(rest, (0..12_000).collect::<Vec<_>>());

    let end = events.next("track").await;
    assert_eq!((&end["track"], &end["index"]), (&json!(null), &json!(-1)));
    assert_eq!(rig.now().await, "-1 stopped 0");
    rig.reported(&[
        "now_playing 1",
        "completed 1",
        "now_playing 2",
        "completed 2",
    ])
    .await;
    let played = rig.fake.world().played_ms.clone();
    assert!(played[1].abs_diff(1500) <= 60, "{played:?}");
}

/// Constant tracks, so that a frame shows each track's level.
fn flat(n: u32, album: &str, ms: u32, left: i16, right: i16) -> fake::Track {
    let file = wav_of(ms * RATE / 1000, |_| (left, right));
    fake::Track {
        file,
        ..track(n, album, 1, ms)
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn two_albums_overlap_for_the_crossfade() {
    let tracks = vec![
        flat(1, "a", 10_000, 16384, 0),
        flat(2, "b", 10_000, 0, 16384),
    ];
    let rig = Rig::with(tracks, "crossfade = 4").await;
    rig.ok("play", json!({ "item": item("playlist", "1-2") }))
        .await;
    let heard = rig.hear(17_000).await;
    let both: Vec<_> = heard
        .iter()
        .filter(|f| f.0 > 0.001 && f.1 > 0.001)
        .collect();
    let overlap = both.len() as f32 / RATE as f32;
    assert!((3.95..=4.0).contains(&overlap), "{overlap} s");
    for (a, b) in both {
        // equal power
        assert!(((a * a + b * b).sqrt() - 0.5).abs() < 0.01, "{a} {b}");
    }
    rig.reported(&[
        "now_playing 1",
        "completed 1",
        "now_playing 2",
        "completed 2",
    ])
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn one_album_has_no_crossfade() {
    let tracks = vec![track(1, "a", 1, 1500), track(2, "a", 2, 1500)];
    let rig = Rig::with(tracks, "crossfade = 1").await;
    rig.play_album("a").await;
    let heard = rig.hear(2000).await;
    let join = heard.iter().position(|f| track_of(*f) == 2).unwrap();
    assert_eq!((count(heard[join - 1]), count(heard[join])), (11_999, 0));
}

#[tokio::test(flavor = "multi_thread")]
async fn next_counts_as_a_skip() {
    let rig = Rig::new(vec![track(1, "a", 1, 20_000), track(2, "a", 2, 20_000)]).await;
    rig.play_album("a").await;
    rig.hear(500).await;
    rig.ok("next", json!({})).await;
    let heard = rig.hear(500).await;
    assert_eq!(track_of(heard[heard.len() - 1]), 2);
    assert_eq!(rig.code("next", json!({})).await, "not_found");
    rig.reported(&["now_playing 1", "skipped 1", "now_playing 2"])
        .await;
    let played = rig.fake.world().played_ms[1];
    assert!((400..=520).contains(&played), "{played}");
}

async fn level(lufs: f64, peak: Option<f64>, normalize: &str) -> f32 {
    let mut one = flat(1, "a", 5000, 16384, 16384);
    one.measured = Some((lufs, peak));
    let rig = Rig::with(vec![one], &format!("normalize = \"{normalize}\"")).await;
    rig.play_album("a").await;
    let heard = rig.hear(300).await;
    20.0 * (heard[heard.len() - 1].0 / 0.5).log10()
}

#[tokio::test(flavor = "multi_thread")]
async fn loudness_is_matched_and_the_peak_capped() {
    let near = |db: f32, wanted: f32| (db - wanted).abs() < 0.01;
    let loud = level(-8.0, None, "track").await;
    assert!(near(loud, -6.0), "{loud}");
    // +6 dB would take the peak to +5.5 dBTP; -0.5 dB leaves it at -1
    let peak = level(-20.0, Some(-0.5), "track").await;
    assert!(near(peak, -0.5), "{peak}");
    let album = level(-8.0, None, "album").await;
    assert!(near(album, -6.0), "{album}");
    let off = level(-8.0, None, "off").await;
    assert!(near(off, 0.0), "{off}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_long_pause_closes_the_output_and_play_opens_it_again() {
    let rig = Rig::with(vec![track(1, "a", 1, 60_000)], "idle_release = 60").await;
    assert!(!rig.sound.is_open(), "closed until something plays");
    rig.play_album("a").await;
    rig.hear(1000).await;
    rig.ok("pause", json!({})).await;
    rig.hear(100).await;
    let place = rig.now().await;
    rig.clock.advance(Duration::from_secs(50));
    rig.settle().await;
    assert!(rig.sound.is_open(), "50 s");
    rig.clock.advance(Duration::from_secs(11));
    rig.settle().await;
    assert!(!rig.sound.is_open(), "61 s");
    assert_eq!(rig.now().await, place);

    rig.ok("play", json!({})).await;
    let heard = rig.hear(500).await;
    assert_eq!(rig.sound.opens.load(Ordering::Acquire), 2);
    let ms: i32 = place.rsplit(' ').next().unwrap().parse().unwrap();
    let last = count(heard[heard.len() - 1]);
    let wanted = (ms + 500) * RATE as i32 / 1000;
    assert!(
        (wanted - 800..=wanted).contains(&last),
        "{last} for {wanted}"
    );
    rig.reported(&["now_playing 1"]).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn pause_holds_the_place_and_toggle_goes_on() {
    let rig = Rig::new(vec![track(1, "a", 1, 60_000)]).await;
    assert_eq!(rig.code("pause", json!({})).await, "not_found");
    assert_eq!(rig.code("play", json!({})).await, "not_found");
    rig.play_album("a").await;
    rig.hear(500).await;
    rig.ok("toggle", json!({})).await;
    let paused = rig.hear(500).await;
    assert_eq!(paused[paused.len() - 1], (0.0, 0.0));
    rig.ok("toggle", json!({})).await;
    let heard = rig.hear(500).await;
    let last = count(heard[heard.len() - 1]);
    assert!((7500..=8100).contains(&last), "{last}");
}

/// The next track's start is already stamped 1.5 s before the end.
#[tokio::test(flavor = "multi_thread")]
async fn a_pause_just_before_the_end_calls_the_next_track_back() {
    for config in ["", "crossfade = 1"] {
        let tracks = vec![track(1, "a", 1, 3000), track(2, "b", 1, 3000)];
        let rig = Rig::with(tracks, config).await;
        rig.ok("play", json!({ "item": item("playlist", "1-2") }))
            .await;
        rig.hear(1900).await;
        rig.ok("pause", json!({})).await;
        let paused = rig.hear(3000).await;
        assert_eq!(paused.iter().filter(|f| track_of(**f) == 2).count(), 0);
        assert_eq!(rig.now().await.split(' ').next(), Some("0"));
        rig.ok("play", json!({})).await;
        let heard = rig.hear(1500).await;
        assert_eq!(track_of(heard[heard.len() - 1]), 2, "{config}");
        if config.is_empty() {
            let join = heard.iter().position(|f| track_of(*f) == 2).unwrap();
            // frame 23 999 of track 1, then track 2
            assert_eq!((count(heard[join - 1]), count(heard[join])), (3999, 0));
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_crossfade_can_be_paused_and_skipped() {
    let tracks = (1..=3)
        .map(|n| track(n, &format!("{n}"), 1, 8000))
        .collect();
    let rig = Rig::with(tracks, "crossfade = 2").await;
    rig.ok("play", json!({ "item": item("playlist", "1-2-3") }))
        .await;
    rig.hear(7000).await;
    assert_eq!(rig.now().await.split(' ').next(), Some("1"));
    rig.ok("pause", json!({})).await;
    let paused = rig.hear(300).await;
    assert_eq!(paused[paused.len() - 1], (0.0, 0.0));
    rig.ok("play", json!({})).await;
    let heard = rig.hear(300).await;
    // at full level, and alone
    assert_eq!(track_of(heard[heard.len() - 1]), 2);
    rig.hear(5500).await;
    assert_eq!(rig.now().await.split(' ').next(), Some("2"), "fading again");
    rig.ok("previous", json!({})).await;
    let heard = rig.hear(300).await;
    assert_eq!(track_of(heard[heard.len() - 1]), 2);
    assert!(count(heard[heard.len() - 1]) < 2500);
}

#[tokio::test(flavor = "multi_thread")]
async fn seeks_land_and_do_not_count_as_heard() {
    let rig = Rig::new(vec![track(1, "a", 1, 30_000), track(2, "a", 2, 2000)]).await;
    rig.play_album("a").await;
    rig.hear(500).await;
    let last = async |ms| {
        let heard = rig.hear(ms).await;
        heard[heard.len() - 1]
    };
    rig.ok("seek", json!({ "to": { "abs": 20_000 } })).await;
    assert!(rig.now().await.ends_with(" 20000"));
    // 20.5 s is frame 164 000, 4000 in the counter
    let at = count(last(500).await);
    assert!((3800..=4100).contains(&at), "{at}");
    rig.ok("seek", json!({ "to": { "rel": -10_000 } })).await;
    let at = count(last(500).await);
    assert!((7300..=8100).contains(&at), "{at}");
    // past the end: the next track
    rig.ok("seek", json!({ "to": { "abs": 86_400_000 } })).await;
    assert_eq!(track_of(last(500).await), 2);
    rig.reported(&["now_playing 1", "completed 1", "now_playing 2"])
        .await;
    let played = rig.fake.world().played_ms[1];
    assert!((1300..=1600).contains(&played), "{played}");
}

#[tokio::test(flavor = "multi_thread")]
async fn previous_starts_over_after_three_seconds() {
    let rig = Rig::new(vec![track(1, "a", 1, 20_000), track(2, "a", 2, 20_000)]).await;
    rig.play_album("a").await;
    rig.hear(100).await;
    rig.ok("next", json!({})).await;
    rig.hear(4000).await;
    rig.ok("previous", json!({})).await;
    assert_eq!(rig.now().await, "1 playing 0");
    rig.hear(500).await;
    rig.ok("previous", json!({})).await;
    assert_eq!(rig.now().await, "0 playing 0");
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_goes_back_to_the_start_of_the_track() {
    let rig = Rig::new(vec![track(1, "a", 1, 20_000)]).await;
    rig.play_album("a").await;
    rig.hear(500).await;
    rig.ok("stop", json!({})).await;
    assert_eq!(rig.now().await, "0 stopped 0");
    let silent = rig.hear(100).await;
    assert_eq!(silent[silent.len() - 1], (0.0, 0.0));
    rig.ok("play", json!({})).await;
    let heard = rig.hear(500).await;
    assert!(count(heard[heard.len() - 1]) < 4000);
    rig.reported(&["now_playing 1", "skipped 1", "now_playing 1"])
        .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn volume_is_kept_across_outputs() {
    let rig = Rig::new(vec![flat(1, "a", 60_000, 16384, 16384)]).await;
    rig.ok("volume", json!({ "to": { "abs": 60 } })).await;
    rig.ok("volume", json!({ "to": { "rel": -10 } })).await;
    assert_eq!(rig.ok("status", json!({})).await["volume"], 50);
    rig.play_album("a").await;
    let heard = rig.hear(300).await;
    assert_eq!(heard[heard.len() - 1].0, 0.25);
    rig.ok("volume", json!({ "to": { "rel": -100 } })).await;
    let heard = rig.hear(300).await;
    assert_eq!(heard[heard.len() - 1].0, 0.0);
}

/// A daemon whose files are in `home`, which outlives it.
async fn daemon_in(home: &std::path::Path) -> Rig {
    let (dir, paths) = (tempfile::tempdir().unwrap(), rig::paths(home));
    Rig::at(dir, paths, fake::Fake::default(), "", rig::TUNING).await
}

fn kept_volume(rig: &Rig) -> String {
    let text = std::fs::read_to_string(&rig.paths.volume);
    text.unwrap_or_default().trim().into()
}

#[tokio::test(flavor = "multi_thread")]
async fn the_volume_outlives_the_daemon() {
    let home = tempfile::tempdir().unwrap();
    let mut rig = daemon_in(home.path()).await;
    assert_eq!(rig.ok("status", json!({})).await["volume"], 100);
    rig.ok("volume", json!({ "to": { "abs": 30 } })).await;
    // a crash: nothing is done on the way out
    rig::until(|| kept_volume(&rig) == "30").await;
    rig.daemon.abort();
    let _ = (&mut rig.daemon).await;
    let mut rig = daemon_in(home.path()).await;
    assert_eq!(rig.ok("status", json!({})).await["volume"], 30);
    // the last of many, right before it quits
    for volume in 31..40 {
        rig.ok("volume", json!({ "to": { "abs": volume } })).await;
    }
    rig.ok("quit", json!({})).await;
    (&mut rig.daemon).await.unwrap().unwrap();
    assert_eq!(kept_volume(&rig), "39");
    let files = std::fs::read_dir(home.path()).unwrap();
    let files = files.filter(|f| {
        f.as_ref()
            .unwrap()
            .path()
            .to_string_lossy()
            .contains("volume")
    });
    assert_eq!(files.count(), 1, "no half-written file stays");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_held_volume_key_writes_now_and_then() {
    let home = tempfile::tempdir().unwrap();
    let rig = daemon_in(home.path()).await;
    rig.ok("volume", json!({ "to": { "abs": 10 } })).await;
    rig::until(|| kept_volume(&rig) == "10").await;
    let since = std::time::Instant::now();
    let mut client = rig.client().await;
    for _ in 0..5 {
        let louder = json!({ "to": { "rel": 5 } });
        client.call("volume", louder).await.unwrap();
    }
    let kept = kept_volume(&rig);
    if since.elapsed() < Duration::from_millis(700) {
        assert_eq!(kept, "10");
    }
    rig::until(|| kept_volume(&rig) == "35").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_damaged_volume_file_means_100() {
    for (text, volume) in [
        ("", 100),
        ("loud", 100),
        ("101", 100),
        ("-1", 100),
        ("0\n", 0),
    ] {
        let home = tempfile::tempdir().unwrap();
        std::fs::write(rig::paths(home.path()).volume, text).unwrap();
        let rig = daemon_in(home.path()).await;
        let status = rig.ok("status", json!({})).await;
        assert_eq!(status["volume"], volume, "{text:?}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lost_output_pauses_and_play_comes_back() {
    let rig = Rig::new(vec![track(1, "a", 1, 60_000)]).await;
    let mut events = rig.client().await;
    events.subscribe(&["error"]).await;
    rig.play_album("a").await;
    rig.hear(1000).await;
    rig.sound.lose();
    assert_eq!(events.next("error").await["code"], "output_lost");
    assert!(rig.now().await.starts_with("0 paused "));
    until_closed(&rig).await;
    rig.ok("play", json!({})).await;
    let heard = rig.hear(500).await;
    let last = count(heard[heard.len() - 1]);
    assert!((11_000..=12_000).contains(&last), "{last}");
}

async fn until_closed(rig: &Rig) {
    rig::until(|| !rig.sound.is_open()).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn another_output_takes_over_and_a_missing_one_is_reported() {
    let rig = Rig::new(vec![track(1, "a", 1, 60_000)]).await;
    let mut events = rig.client().await;
    events.subscribe(&["error"]).await;
    rig.play_album("a").await;
    rig.hear(1000).await;
    let outputs = rig.ok("outputs.list", json!({})).await;
    assert_eq!(
        (&outputs["active"], &outputs["missing"]),
        (&json!("Speakers"), &json!(null))
    );
    rig.ok("config.set", json!({ "key": "output", "value": "Gone" }))
        .await;
    let error = events.next("error").await;
    assert_eq!(error["code"], "not_found");
    assert!(error["message"].as_str().unwrap().contains("Gone"));
    let outputs = rig.ok("outputs.list", json!({})).await;
    assert_eq!(
        (&outputs["active"], &outputs["missing"]),
        (&json!("Speakers"), &json!("Gone"))
    );
    let heard = rig.hear(500).await;
    let last = count(heard[heard.len() - 1]);
    assert!(
        (11_000..=12_000).contains(&last),
        "goes on at its place: {last}"
    );
    rig.ok("config.set", json!({ "key": "output", "value": "USB DAC" }))
        .await;
    let outputs = rig.ok("outputs.list", json!({})).await;
    assert_eq!(
        (&outputs["active"], &outputs["missing"]),
        (&json!("USB DAC"), &json!(null))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_play_without_a_sound_device_is_an_error() {
    let rig = Rig::new(vec![track(1, "a", 1, 5000), track(2, "a", 2, 5000)]).await;
    rig.sound.refuses.store(true, Ordering::Release);
    for (cmd, args) in [
        ("queue.add", json!({ "item": item("album", "a") })),
        ("play", json!({ "item": item("album", "a") })),
        ("next", json!({})),
        ("previous", json!({})),
        ("queue.jump", json!({ "index": 1 })),
        ("play", json!({})),
    ] {
        let answer = rig.call(cmd, args).await;
        let code = answer.as_ref().map_err(|(code, _)| code.as_str());
        assert_eq!(code, Err("output_lost"), "{cmd}");
    }
    rig.sound.refuses.store(false, Ordering::Release);
    rig.ok("play", json!({})).await;
    assert_eq!(track_of(*rig.hear(200).await.last().unwrap()), 2);
}

/// Paused for so long that the output was released; it now takes `slow_ms`.
async fn released(slow_ms: u64) -> Rig {
    let rig = Rig::new(vec![track(1, "a", 1, 60_000)]).await;
    rig.play_album("a").await;
    rig.hear(1000).await;
    rig.ok("pause", json!({})).await;
    rig.clock.advance(Duration::from_secs(3600));
    until_closed(&rig).await;
    rig.sound.slow_ms.store(slow_ms, Ordering::Release);
    rig
}

#[tokio::test(flavor = "multi_thread")]
async fn a_play_answers_before_a_slow_output_is_open() {
    let rig = released(3000).await;
    let asked = std::time::Instant::now();
    rig.ok("play", json!({})).await;
    assert!(rig.now().await.starts_with("0 playing"));
    rig.ok("seek", json!({ "to": { "abs": 1500 } })).await;
    rig.ok("volume", json!({ "to": { "abs": 50 } })).await;
    assert!(asked.elapsed() < Duration::from_millis(2500));
    assert!(!rig.sound.is_open());
    let heard = rig.hear(500).await;
    // 2 s is frame 16 000, at half the level
    let last = heard[heard.len() - 1];
    assert!((7500..=8010).contains(&count(last)), "{last:?}");
    assert_eq!(rig.sound.opens.load(Ordering::Acquire), 2);
    rig.reported(&["now_playing 1"]).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pause_while_the_output_opens_holds() {
    let rig = released(500).await;
    rig.ok("play", json!({})).await;
    rig.ok("pause", json!({})).await;
    rig::until(|| rig.sound.is_open()).await;
    let heard = rig.hear(300).await;
    assert!(heard.iter().all(|frame| *frame == (0.0, 0.0)));
    assert!(rig.now().await.starts_with("0 paused"));
    rig.ok("play", json!({})).await;
    assert_eq!(track_of(*rig.hear(300).await.last().unwrap()), 1);
    assert_eq!(rig.sound.opens.load(Ordering::Acquire), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_output_that_fails_late_is_an_event_and_pauses() {
    let rig = released(1000).await;
    let mut events = rig.client().await;
    events.subscribe(&["error"]).await;
    rig.sound.refuses.store(true, Ordering::Release);
    let place = rig.now().await;
    rig.play_album("a").await;
    assert_eq!(events.next("error").await["code"], "output_lost");
    assert_eq!(rig.now().await, "0 paused 0", "after {place}");
    rig.sound.refuses.store(false, Ordering::Release);
    rig.ok("play", json!({})).await;
    assert_eq!(track_of(*rig.hear(300).await.last().unwrap()), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_output_that_came_back_is_used_when_it_is_set_again() {
    let rig = Rig::with(vec![track(1, "a", 1, 60_000)], "output = \"USB DAC\"").await;
    *rig.sound.devices.lock().unwrap() = vec!["Speakers"];
    rig.play_album("a").await;
    rig.hear(100).await;
    let active = async || rig.ok("outputs.list", json!({})).await["active"].clone();
    assert_eq!(active().await, "Speakers");
    *rig.sound.devices.lock().unwrap() = vec!["Speakers", "USB DAC"];
    let same = json!({ "key": "output", "value": "USB DAC" });
    rig.ok("config.set", same).await;
    assert_eq!(active().await, "USB DAC");
    let heard = rig.hear(200).await;
    assert_eq!(track_of(*heard.last().unwrap()), 1, "it plays on");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_queue_add_that_fails_leaves_the_queue_alone() {
    let rig = Rig::new(vec![track(1, "a", 1, 5000), track(2, "a", 2, 5000)]).await;
    let add = || json!({ "item": item("album", "a") });
    rig.play_album("a").await;
    let first = rig.ok("queue.list", json!({})).await["revision"].as_u64();
    rig.ok("queue.clear", json!({})).await;
    rig.clock.advance(Duration::from_secs(3600));
    until_closed(&rig).await;
    rig.sound.refuses.store(true, Ordering::Release);
    for _ in 0..2 {
        assert_eq!(rig.code("queue.add", add()).await, "output_lost");
        let queue = rig.ok("queue.list", json!({})).await;
        assert_eq!(queue, json!({ "revision": 0, "index": -1, "items": [] }));
    }
    assert_eq!(rig.now().await, "-1 stopped 0");
    rig.sound.refuses.store(false, Ordering::Release);
    rig.ok("queue.add", add()).await;
    let queue = rig.ok("queue.list", json!({})).await;
    assert_eq!(queue["items"].as_array().unwrap().len(), 2);
    assert!(queue["revision"].as_u64() > first, "{queue}");
    rig.hear(200).await;
    assert!(rig.now().await.starts_with("0 playing"));
}
