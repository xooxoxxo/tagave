//! Audio over a network that misbehaves, and the Opus cache.

use std::fs;
use std::time::Duration;

use serde_json::json;

use crate::fake::Trouble;
use crate::length::cached;
use crate::rig::{Rig, item, track, wav};
use crate::{count, track_of};

const OPUS: &[u8] = include_bytes!("../../../engine/tests/fixtures/sine.opus");

/// `range` of each request for original audio.
fn ranges(rig: &Rig) -> Vec<String> {
    let world = rig.fake.world();
    world
        .audio
        .iter()
        .map(|(request, _)| request.clone())
        .collect()
}

fn cut(after: usize) -> Trouble {
    Trouble {
        cut_after: Some(after),
        ..Trouble::default()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_broken_stream_goes_on_from_the_byte_it_reached() {
    let rig = Rig::new(vec![track(1, "a", 1, 5000)]).await;
    let quiet = Trouble {
        quiet_after: Some(40_960),
        ..Trouble::default()
    };
    // the first answer is closed when the decoder looks at the end
    rig.fake.world().trouble = vec![Trouble::default(), cut(40_960), quiet];
    rig.play_album("a").await;
    let heard = rig.hear(5200).await;
    let start = heard.iter().position(|f| count(*f) == 200).unwrap();
    for (i, frame) in heard[start..start + 39_000].iter().enumerate() {
        assert_eq!(count(*frame), (200 + i as i32) % 20_000, "frame {i}");
    }
    let ranges = ranges(&rig);
    let from = |range: &String| {
        let from = range.strip_prefix("1 original bytes=").unwrap();
        from.strip_suffix('-').unwrap().parse::<usize>().unwrap()
    };
    let from: Vec<_> = ranges.iter().map(from).collect();
    assert_eq!(from.len(), 4, "{from:?}");
    assert_eq!(from[2..], [from[1] + 40_960, from[1] + 81_920]);
    rig.reported(&["now_playing 1", "completed 1"]).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_without_ranges_still_plays() {
    let rig = Rig::new(vec![track(1, "a", 1, 3000)]).await;
    let whole = Trouble {
        no_ranges: true,
        ..Trouble::default()
    };
    let broken = Trouble {
        cut_after: Some(40_960),
        ..whole
    };
    rig.fake.world().trouble = vec![broken, whole];
    rig.play_album("a").await;
    let heard = rig.hear(2900).await;
    let at = count(heard[heard.len() - 1]);
    assert!((2000..=3300).contains(&at), "{at}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_that_changed_is_loaded_again() {
    let rig = Rig::new(vec![track(1, "a", 1, 5000)]).await;
    rig.fake.world().trouble = vec![cut(40_960)];
    rig.fake.world().swap = Some(crate::fake::Track {
        etag: "\"new\"".into(),
        file: wav(7, 40_000),
        ..track(1, "a", 1, 5000)
    });
    rig.play_album("a").await;
    let mut last = 0;
    for _ in 0..400 {
        rig.render(10).iter().for_each(|f| last = track_of(*f));
        if last == 7 {
            // from its start, not the old file's bytes with the new ones after
            let ranges = ranges(&rig);
            let starts = ranges.iter().filter(|r| r.ends_with("bytes=0-"));
            assert_eq!(starts.count(), 2, "{ranges:?}");
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("the new file never played: {:?}", ranges(&rig));
}

/// Both the events and the status tell that the track waits for data.
async fn waits(rig: &Rig, states: &mut crate::rig::Client) {
    states.subscribe(&["state"]).await;
    let mut state = rig.ok("status", json!({})).await;
    while state.get("waiting").is_none() {
        state = states.next("state").await;
    }
    for state in [state, rig.ok("status", json!({})).await] {
        assert_eq!(state["waiting"], "Waiting for the server");
        assert_eq!(state["state"], "playing");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_track_that_does_not_load_waits_for_the_server() {
    let rig = Rig::new(vec![track(1, "a", 1, 5000)]).await;
    rig.fake.world().audio_status = Some((0, 503));
    let mut states = rig.client().await;
    let played = rig.play_album("a").await;
    assert_eq!(played["queued"]["tracks"], 1);
    let status = rig.ok("status", json!({})).await;
    assert_eq!(status.get("waiting"), None, "not at once");
    waits(&rig, &mut states).await;
    // nobody waits for a track that is paused
    rig.ok("pause", json!({})).await;
    let status = rig.ok("status", json!({})).await;
    assert_eq!(status.get("waiting"), None);
    rig.ok("play", json!({})).await;
    rig.fake.world().audio_status = None;
    assert_eq!(track_of(*rig.hear(300).await.last().unwrap()), 1);
    let status = rig.ok("status", json!({})).await;
    assert_eq!(status.get("waiting"), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stall_is_reported_and_the_track_goes_on_after_it() {
    let rig = Rig::new(vec![track(1, "a", 1, 5000)]).await;
    let mut events = rig.client().await;
    events.subscribe(&["underrun", "error"]).await;
    // up to 3.3 s of audio, then only errors
    rig.fake.world().trouble = vec![Trouble::default(), cut(40_960)];
    rig.fake.world().audio_status = Some((2, 503));
    rig.play_album("a").await;
    rig.settle().await;
    rig.render(4000);
    assert_eq!(events.event().await["event"], "underrun");
    // it keeps asking
    let asked = ranges(&rig).len();
    crate::rig::until(|| ranges(&rig).len() > asked + 1).await;
    assert!(rig.now().await.starts_with("0 playing"));
    let mut states = rig.client().await;
    // On a busy machine the decoder may not have caught up during that
    // render, so audio that came is still to be heard: the track waits for
    // the server only once it is. Play on, for a while at most.
    for _ in 0..1000 {
        if rig.ok("status", json!({})).await.get("waiting").is_some() {
            break;
        }
        rig.render(50);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    waits(&rig, &mut states).await;
    rig.fake.world().audio_status = None;
    let heard = rig.hear(4800).await;
    while states.next("state").await.get("waiting").is_some() {}
    let last = heard.iter().rfind(|f| track_of(**f) == 1);
    assert_eq!(count(*last.unwrap()), 19_999, "the last frame, 39 999");
    rig.reported(&["now_playing 1", "completed 1"]).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stream_that_stays_away_is_an_error_at_its_place() {
    // long enough that the second one is not loaded yet
    let tracks = vec![track(1, "a", 1, 20_000), track(2, "a", 2, 5000)];
    let rig = Rig::tuned(tracks, "", Duration::from_millis(100)).await;
    let mut events = rig.client().await;
    events.subscribe(&["error"]).await;
    rig.fake.world().trouble = vec![Trouble::default(), cut(40_960)];
    rig.fake.world().audio_status = Some((2, 503));
    rig.play_album("a").await;
    let playing = async {
        loop {
            rig.render(20);
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    let error = tokio::select! {
        error = events.next("error") => error,
        () = playing => unreachable!(),
    };
    assert_eq!(error["code"], "server");
    // not the next track, and not the start
    let now = rig.now().await;
    let place: u32 = now.strip_prefix("0 paused ").unwrap().parse().unwrap();
    assert!((1000..=3500).contains(&place), "{now}");
    let asked = ranges(&rig).len();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(ranges(&rig).len(), asked, "it stopped asking");
    rig.reported(&["now_playing 1"]).await;

    rig.fake.world().audio_status = None;
    rig.ok("seek", json!({ "to": { "abs": 4000 } })).await;
    rig.ok("play", json!({})).await;
    let heard = rig.hear(500).await;
    let at = count(heard[heard.len() - 1]);
    assert!((15_000..=16_000).contains(&at), "{at}");
}

/// Every answer starts the file again and breaks at the same byte: bytes
/// that were had before are no progress, so the daemon gives up.
#[tokio::test(flavor = "multi_thread")]
async fn a_stream_that_repeats_what_was_had_is_given_up() {
    let tracks = vec![track(1, "a", 1, 20_000)];
    let rig = Rig::tuned(tracks, "", Duration::from_millis(100)).await;
    let mut events = rig.client().await;
    events.subscribe(&["error"]).await;
    let again = Trouble {
        no_ranges: true,
        ..cut(40_960)
    };
    rig.fake.world().trouble = [vec![Trouble::default()], vec![again; 10_000]].concat();
    rig.play_album("a").await;
    let playing = async {
        loop {
            rig.render(20);
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    let error = tokio::time::timeout(Duration::from_secs(10), async {
        tokio::select! {
            error = events.next("error") => error,
            () = playing => unreachable!(),
        }
    });
    let error = error.await.expect("it gave up");
    assert_eq!(error["code"], "server", "{error}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_track_that_fails_is_skipped_but_not_the_whole_queue() {
    let tracks = (1..=9).map(|n| track(n, "a", n, 20_000)).collect();
    let rig = Rig::new(tracks).await;
    let mut events = rig.client().await;
    events.subscribe(&["error"]).await;
    rig.fake.world().audio_status = Some((0, 409));
    rig.play_album("a").await;
    for n in 1..=5 {
        let error = events.next("error").await;
        assert!(
            error["message"]
                .as_str()
                .unwrap()
                .starts_with(&format!("Track {n}: ")),
            "{error}"
        );
    }
    assert_eq!(rig.now().await, "4 paused 0");
    assert_eq!(ranges(&rig).len(), 5);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_codec_the_engine_lacks_comes_as_opus() {
    let mut dsd = track(1, "a", 1, 1000);
    dsd.codec = "DSD".into();
    // called PCM, but nothing the decoder knows
    let mut odd = track(2, "b", 1, 1000);
    odd.file = vec![7; 50_000];
    let rig = Rig::new(vec![dsd, odd]).await;
    rig.fake.world().opus = OPUS.into();
    for (album, n, wanted) in [
        ("a", 1, vec!["1 opus320 all"]),
        (
            "b",
            2,
            vec!["1 opus320 all", "2 original bytes=0-", "2 opus320 all"],
        ),
        // from the cache
        (
            "a",
            1,
            vec!["1 opus320 all", "2 original bytes=0-", "2 opus320 all"],
        ),
    ] {
        rig.play_album(album).await;
        let heard = rig.hear(500).await;
        let loudest = heard.iter().map(|f| f.0).fold(0.0, f32::max);
        assert!(loudest > 0.05, "{album}: {loudest}");
        assert_eq!(ranges(&rig), wanted);
        assert!(cached(&rig, n) == [OPUS]);
    }
}

/// The server answers the look at the original without a length: its ETag
/// still tells a replaced file from the one that was transcoded.
#[tokio::test(flavor = "multi_thread")]
async fn a_replaced_original_is_transcoded_again_without_a_length() {
    let mut dsd = track(1, "a", 1, 1000);
    dsd.codec = "DSD".into();
    let rig = Rig::new(vec![dsd]).await;
    rig.fake.world().opus = OPUS.into();
    rig.fake.world().versions_whole = true;
    for (etag, wanted) in [
        ("\"1\"", 1),
        // the same file: from the cache
        ("\"1\"", 1),
        ("\"new\"", 2),
    ] {
        rig.fake.world().tracks[0].etag = etag.into();
        rig.play_album("a").await;
        rig.hear(300).await;
        assert_eq!(ranges(&rig).len(), wanted, "{etag}: {:?}", ranges(&rig));
    }
}

/// Neither a length nor a tag: which file it is cannot be told, so its
/// transcode is played but not kept, and the cache does not fill with copies.
#[tokio::test(flavor = "multi_thread")]
async fn a_transcode_that_cannot_be_verified_is_not_kept() {
    let mut dsd = track(1, "a", 1, 1000);
    dsd.codec = "DSD".into();
    dsd.etag = String::new();
    let rig = Rig::new(vec![dsd]).await;
    rig.fake.world().opus = OPUS.into();
    rig.fake.world().versions_whole = true;
    for wanted in [1, 2] {
        rig.play_album("a").await;
        let heard = rig.hear(300).await;
        let loudest = heard.iter().map(|f| f.0).fold(0.0, f32::max);
        assert!(loudest > 0.05, "{loudest}");
        assert_eq!(ranges(&rig).len(), wanted);
        assert!(cached(&rig, 1).is_empty(), "kept");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_oldest_cache_files_go_first() {
    let mut tracks: Vec<_> = (1..=3)
        .map(|n| track(n, &format!("{n}"), 1, 1000))
        .collect();
    tracks
        .iter_mut()
        .for_each(|track| track.codec = "WavPack".into());
    // room for two
    let rig = Rig::with(tracks, &format!("cache_max = {}", OPUS.len() * 2)).await;
    rig.fake.world().opus = OPUS.into();
    let here = || {
        let here = |n: &u32| !cached(&rig, *n).is_empty();
        (1..=3).filter(here).collect::<Vec<u32>>()
    };
    for (n, left) in [
        (1, vec![1]),
        (2, vec![1, 2]),
        (1, vec![1, 2]),
        (3, vec![1, 3]),
    ] {
        rig.play_album(&format!("{n}")).await;
        rig.hear(100).await;
        assert_eq!(here(), left, "after {n}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn audio_has_its_own_connections() {
    let rig = Rig::new(vec![track(1, "a", 1, 20_000), track(2, "a", 2, 20_000)]).await;
    rig.ok("play", json!({ "item": item("album", "a") })).await;
    rig.hear(200).await;
    rig.ok("next", json!({})).await;
    rig.hear(200).await;
    rig.reported(&["now_playing 1", "skipped 1", "now_playing 2"])
        .await;
    let world = rig.fake.world();
    for (request, port) in &world.audio {
        let shared = world.calls.iter().find(|(_, other)| other == port);
        assert_eq!(shared, None, "{request}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cache_that_cannot_be_written_is_said_plainly() {
    let mut dsd = track(1, "a", 1, 1000);
    dsd.codec = "DSD".into();
    let rig = Rig::new(vec![dsd]).await;
    fs::write(rig.dir.path().join("cache"), "a file").unwrap();
    let mut events = rig.client().await;
    events.subscribe(&["error"]).await;
    rig.play_album("a").await;
    let error = events.next("error").await;
    let message = error["message"].as_str().unwrap();
    assert!(
        message.starts_with("The cache folder failed: "),
        "{message}"
    );
}

/// ALAC in an MP4 whose index comes after 8 MB of nothing.
fn index_last() -> Vec<u8> {
    let file = include_bytes!("../../../engine/tests/fixtures/sine-alac.m4a");
    let (audio, index) = file.split_at(22_279);
    let gap = 8_000_000u32;
    let mut out = audio.to_vec();
    out.extend(gap.to_be_bytes());
    out.extend(b"free");
    out.resize(audio.len() + gap as usize, 0);
    out.extend(index);
    out
}

/// The person has four; two are for their other devices. `Open` in the fake
/// notices a third.
#[tokio::test(flavor = "multi_thread")]
async fn at_most_two_streams_are_open() {
    // minutes long: what is not played stays at the server
    let long = |n, album| track(n, album, 1, 400_000);
    let mp4 = crate::fake::Track {
        codec: "ALAC".into(),
        file: index_last(),
        ..track(3, "c", 1, 1000)
    };
    let rig = Rig::with(vec![long(1, "a"), long(2, "b"), mp4], "crossfade = 12").await;
    for pair in ["1-2", "1-3"] {
        rig.ok("play", json!({ "item": item("playlist", pair) }))
            .await;
        rig.hear(100).await;
        for to in [100_000, 379_000] {
            rig.ok("seek", json!({ "to": { "abs": to } })).await;
            rig.hear(100).await;
            assert!(!rig.fake.world().over, "{pair}: a third one at {to} ms");
        }
        let next = &pair[2..];
        assert!(ranges(&rig).iter().any(|r| r.starts_with(next)), "{pair}");
    }
}
