//! Tracks that end before or after they should, and what the cache keeps.

use std::fs;
use std::time::Duration;

use serde_json::json;

use crate::fake::{Track, track_id};
use crate::rig::{RATE, Rig, item, track};
use crate::{count, track_of};

const OPUS: &[u8] = include_bytes!("../../../engine/tests/fixtures/sine.opus");

/// The sine, `seconds` long: its one full page again and again.
fn opus(seconds: u32) -> Vec<u8> {
    let (headers, page) = (&OPUS[..137], &OPUS[137..17_386]);
    let mut out = headers.to_vec();
    for n in 1..=seconds {
        let mut page = page.to_vec();
        page[6..14].copy_from_slice(&(u64::from(n) * 48_000).to_le_bytes());
        page[18..22].copy_from_slice(&(n + 1).to_le_bytes());
        page[22..26].fill(0);
        let crc = page.iter().fold(0u32, |crc, byte| {
            (0..8).fold(crc ^ u32::from(*byte) << 24, |crc, _| {
                let carry = if crc >> 31 == 1 { 0x04c1_1db7 } else { 0 };
                crc << 1 ^ carry
            })
        });
        page[22..26].copy_from_slice(&crc.to_le_bytes());
        out.extend(page);
    }
    out
}

/// A track that only comes as Opus.
fn dsd(n: u32, album: &str, ms: u32) -> Track {
    Track {
        codec: "DSD".into(),
        ..track(n, album, 1, ms)
    }
}

fn asked(rig: &Rig) -> usize {
    let world = rig.fake.world();
    let opus = world.audio.iter().filter(|(r, _)| r.contains("opus"));
    opus.count()
}

/// The cached files of track `n`.
pub fn cached(rig: &Rig, n: u32) -> Vec<Vec<u8>> {
    let files = fs::read_dir(rig.dir.path().join("cache"));
    let files = files.into_iter().flatten().map(|file| file.unwrap());
    let ours = files.filter(|f| f.file_name().to_str().unwrap().starts_with(&track_id(n)));
    ours.map(|file| fs::read(file.path()).unwrap()).collect()
}

/// A WAV whose header says `says` ms, with `has` ms of audio.
fn short(n: u32, album: &str, says: u32, has: u32) -> Track {
    let mut track = track(n, album, 1, says);
    track.file.truncate((44 + has * RATE / 1000 * 4) as usize);
    track
}

#[tokio::test(flavor = "multi_thread")]
async fn a_transcode_that_always_breaks_off_fails_the_track() {
    let rig = Rig::new(vec![dsd(1, "a", 30_000), track(2, "b", 1, 5000)]).await;
    rig.fake.world().opus = opus(30);
    rig.fake.world().opus_cut = Some(40_960);
    let mut events = rig.client().await;
    events.subscribe(&["error"]).await;
    rig.ok("play", json!({ "item": item("playlist", "1-2") }))
        .await;
    let error = tokio::time::timeout(Duration::from_secs(10), events.next("error")).await;
    let error = error.unwrap_or_else(|_| panic!("no error after {} downloads", asked(&rig)));
    assert!(error["message"].as_str().unwrap().starts_with("Track 1: "));
    assert!(asked(&rig) <= 5, "{}", asked(&rig));
    assert_eq!(track_of(*rig.hear(200).await.last().unwrap()), 2);
    assert!(cached(&rig, 1).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_shortened_transcode_is_not_kept() {
    let rig = Rig::new(vec![dsd(1, "a", 30_000)]).await;
    rig.fake.world().opus = opus(30);
    rig.fake.world().opus_first = vec![opus(10)];
    rig.play_album("a").await;
    rig.hear(100).await;
    assert!(cached(&rig, 1) == [opus(30)], "the whole one");
    assert_eq!(asked(&rig), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_transcode_that_never_comes_whole_fails_the_track() {
    let rig = Rig::new(vec![dsd(1, "a", 60_000)]).await;
    rig.fake.world().opus_first = (2..40).step_by(3).map(opus).collect();
    let mut events = rig.client().await;
    events.subscribe(&["error", "underrun"]).await;
    rig.play_album("a").await;
    rig.settle().await;
    assert!(cached(&rig, 1).is_empty());
    assert_eq!(events.event().await["event"], "error");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_transcode_within_the_tolerance_is_taken_at_once() {
    // 2 s, or 1% of a long track
    let rig = Rig::new(vec![dsd(1, "a", 11_900), dsd(2, "b", 302_500)]).await;
    for (n, album, seconds) in [(1, "a", 10), (2, "b", 300)] {
        rig.fake.world().opus = opus(seconds);
        rig.play_album(album).await;
        rig.hear(100).await;
        assert_eq!((asked(&rig), cached(&rig, n).len()), (n as usize, 1));
    }
}

/// The library's length is wrong: the second answer agrees with the first.
#[tokio::test(flavor = "multi_thread")]
async fn a_transcode_of_a_track_with_a_wrong_length_plays_and_is_kept() {
    let rig = Rig::new(vec![dsd(1, "a", 60_000)]).await;
    rig.fake.world().opus = opus(3);
    let mut events = rig.client().await;
    events.subscribe(&["error"]).await;
    for _ in 0..2 {
        rig.play_album("a").await;
        rig.hear(3500).await;
        assert_eq!(rig.now().await, "-1 stopped 0");
        assert_eq!(asked(&rig), 2);
    }
    rig.reported(&[
        "now_playing 1",
        "completed 1",
        "now_playing 1",
        "completed 1",
    ])
    .await;
    let played = rig.fake.world().played_ms[1];
    assert!((2900..=3100).contains(&played), "{played}");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_answer_that_is_not_audio_is_not_kept() {
    let rig = Rig::new(vec![dsd(1, "a", 3000)]).await;
    rig.fake.world().opus = b"<html>Who are you?</html>".repeat(100);
    let mut events = rig.client().await;
    events.subscribe(&["error"]).await;
    rig.play_album("a").await;
    assert_eq!(events.next("error").await["code"], "server");
    assert!(cached(&rig, 1).is_empty());
    rig.fake.world().opus = opus(3);
    rig.ok("play", json!({})).await;
    rig.hear(100).await;
    assert_eq!(cached(&rig, 1).len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_damaged_cache_file_is_replaced() {
    let rig = Rig::new(vec![dsd(1, "a", 3000)]).await;
    rig.fake.world().opus = opus(3);
    rig.play_album("a").await;
    rig.hear(100).await;
    for file in fs::read_dir(rig.dir.path().join("cache")).unwrap() {
        fs::write(file.unwrap().path(), "damaged").unwrap();
    }
    rig.play_album("a").await;
    rig.hear(100).await;
    assert!(cached(&rig, 1) == [opus(3)]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_replaced_file_is_transcoded_again() {
    let rig = Rig::new(vec![dsd(1, "a", 3000)]).await;
    rig.fake.world().opus = opus(3);
    for (etag, downloads) in [("\"1\"", 1), ("\"1\"", 1), ("\"new\"", 2)] {
        rig.fake.world().tracks[0].etag = etag.into();
        rig.play_album("a").await;
        rig.hear(100).await;
        assert_eq!(asked(&rig), downloads, "{etag}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn audio_that_stops_early_is_an_error_and_not_a_whole_play() {
    let rig = Rig::new(vec![short(1, "a", 20_000, 8000), track(2, "b", 1, 5000)]).await;
    let mut events = rig.client().await;
    events.subscribe(&["error"]).await;
    rig.ok("play", json!({ "item": item("playlist", "1-2") }))
        .await;
    let heard = rig.hear(8500).await;
    assert_eq!(track_of(*heard.last().unwrap()), 2);
    rig.reported(&["now_playing 1", "skipped 1", "now_playing 2"])
        .await;
    let played = rig.fake.world().played_ms[1];
    assert!((7800..=8100).contains(&played), "{played}");
    let error = events.next("error").await;
    assert!(
        error["message"].as_str().unwrap().starts_with("Track 1: "),
        "{error}"
    );
}

/// Either length can be wrong; a track that reaches one of them is whole.
#[tokio::test(flavor = "multi_thread")]
async fn a_wrong_length_is_no_error() {
    let longer_library = Track {
        duration_ms: 20_000,
        ..track(1, "a", 1, 3000)
    };
    let longer_header = Track {
        duration_ms: 3000,
        ..short(1, "a", 20_000, 3000)
    };
    let a_bit_short = short(1, "a", 4900, 3000);
    for one in [longer_library, longer_header, a_bit_short] {
        let rig = Rig::new(vec![one, track(2, "b", 1, 5000)]).await;
        let mut events = rig.client().await;
        events.subscribe(&["error"]).await;
        rig.ok("play", json!({ "item": item("playlist", "1-2") }))
            .await;
        let heard = rig.hear(3500).await;
        // frames 3999 and 23 999, its last
        let ends = heard
            .iter()
            .filter(|f| (count(**f), track_of(**f)) == (3999, 1));
        assert_eq!(ends.count(), 2);
        rig.reported(&["now_playing 1", "completed 1", "now_playing 2"])
            .await;
        let played = rig.fake.world().played_ms[1];
        assert!((2900..=3100).contains(&played), "{played}");
    }
}

/// Its crossfade was stamped for 4 s, and it ends at 3.5 s.
#[tokio::test(flavor = "multi_thread")]
async fn an_end_before_the_crossfade_leaves_the_next_track_at_full_level() {
    let two = Track {
        file: crate::rig::wav_of(5 * RATE, |_| (16_384, 200)),
        ..track(2, "b", 1, 5000)
    };
    let rig = Rig::with(vec![short(1, "a", 5000, 3500), two], "crossfade = 1").await;
    rig.ok("play", json!({ "item": item("playlist", "1-2") }))
        .await;
    let heard = rig.hear(5500).await;
    let start = heard.iter().position(|f| track_of(*f) == 2).unwrap();
    let dip = heard[start..].iter().position(|f| f.0 != 0.5);
    assert_eq!(dip, None, "frames after the start of track 2");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cached_track_plays_while_the_server_is_away() {
    let rig = Rig::new(vec![dsd(1, "a", 3000)]).await;
    rig.fake.world().opus = opus(3);
    rig.play_album("a").await;
    rig.hear(100).await;
    let mut events = rig.client().await;
    events.subscribe(&["error"]).await;
    // 0: it does not answer
    for status in [503, 429, 0] {
        rig.fake.world().versions_status = Some(status);
        rig.play_album("a").await;
        let heard = rig.hear(200).await;
        let loudest = heard.iter().map(|f| f.0).fold(0.0, f32::max);
        assert!(loudest > 0.05, "{status}: {loudest}");
        assert_eq!(asked(&rig), 1, "{status}");
    }
    // an answer about the track or the person is not passed over
    for status in [403, 404] {
        rig.fake.world().versions_status = Some(status);
        rig.play_album("a").await;
        events.next("error").await;
        assert_eq!(rig.now().await, "0 paused 0", "{status}");
    }
}

/// The cache is shared by every sign-in, and two servers can share track ids
/// (a restored copy of a library): a transcode from another server is not
/// played while this one is away.
#[tokio::test(flavor = "multi_thread")]
async fn a_track_cached_from_another_server_is_not_played() {
    let rig = Rig::new(vec![dsd(1, "a", 3000)]).await;
    rig.fake.world().opus = opus(3);
    rig.play_album("a").await;
    rig.hear(100).await;
    rig.ok("stop", json!({})).await;
    // the same file, as another server's
    let folder = rig.dir.path().join("cache");
    let id = track_id(1);
    for file in fs::read_dir(&folder).unwrap() {
        let path = file.unwrap().path();
        let name = path.file_name().unwrap().to_str().unwrap().to_owned();
        if let Some(rest) = name.strip_prefix(&format!("{id}-")) {
            let version = rest.rsplit('-').next().unwrap();
            let other = folder.join(format!("{id}-ffffffffffffffff-{version}"));
            fs::rename(&path, other).unwrap();
        }
    }
    assert_eq!(cached(&rig, 1).len(), 1);
    // away for a moment: it waits for this server instead of playing the
    // other one's file, then transcodes the track again
    rig.fake.world().versions_status = Some(503);
    rig.play_album("a").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    rig.fake.world().versions_status = None;
    rig.hear(100).await;
    assert_eq!(asked(&rig), 2, "another server's transcode played");
}
