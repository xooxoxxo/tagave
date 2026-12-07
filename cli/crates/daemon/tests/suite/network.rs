//! Audio over a network that misbehaves, and the Opus cache.

use std::fs;
use std::time::Duration;

use serde_json::json;

use crate::fake::{Trouble, track_id};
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
    rig.fake.world().trouble = vec![cut(40_960), quiet];
    rig.play_album("a").await;
    let heard = rig.hear(5200).await;
    let start = heard.iter().position(|f| count(*f) == 200).unwrap();
    for (i, frame) in heard[start..start + 39_000].iter().enumerate() {
        assert_eq!(count(*frame), (200 + i as i32) % 20_000, "frame {i}");
    }
    assert_eq!(
        ranges(&rig),
        [
            "1 original bytes=0-",
            "1 original bytes=40960-",
            "1 original bytes=81920-"
        ]
    );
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

#[tokio::test(flavor = "multi_thread")]
async fn a_stall_is_reported_and_the_track_goes_on_after_it() {
    let rig = Rig::new(vec![track(1, "a", 1, 5000)]).await;
    let mut events = rig.client().await;
    events.subscribe(&["underrun", "error"]).await;
    // 1.28 s of audio, then only errors
    rig.fake.world().trouble = vec![cut(40_960)];
    rig.fake.world().audio_status = Some((1, 503));
    rig.play_album("a").await;
    rig.settle().await;
    rig.render(2000);
    assert_eq!(events.event().await["event"], "underrun");
    // it keeps asking
    let asked = ranges(&rig).len();
    crate::rig::until(|| ranges(&rig).len() > asked + 1).await;
    assert!(rig.now().await.starts_with("0 playing"));
    rig.fake.world().audio_status = None;
    let heard = rig.hear(4500).await;
    let last = heard.iter().rfind(|f| track_of(**f) == 1);
    assert_eq!(count(*last.unwrap()), 19_999, "the last frame, 39 999");
    rig.reported(&["now_playing 1", "completed 1"]).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stream_that_stays_away_is_an_error_at_its_place() {
    let tracks = vec![track(1, "a", 1, 5000), track(2, "a", 2, 5000)];
    let rig = Rig::tuned(tracks, "", Duration::from_millis(100)).await;
    let mut events = rig.client().await;
    events.subscribe(&["error"]).await;
    rig.fake.world().trouble = vec![cut(40_960)];
    rig.fake.world().audio_status = Some((1, 503));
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
    assert!((1000..=1280).contains(&place), "{now}");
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
        let file = rig
            .dir
            .path()
            .join(format!("cache/{}-1000.opus", track_id(n)));
        assert_eq!(fs::read(file).unwrap(), OPUS);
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
    let cached = || {
        let here = |n: &u32| {
            rig.dir
                .path()
                .join(format!("cache/{}-1000.opus", track_id(*n)))
                .exists()
        };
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
        assert_eq!(cached(), left, "after {n}");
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
