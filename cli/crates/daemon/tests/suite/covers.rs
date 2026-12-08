//! `cover`: an image file for a queue track, fetched beside the audio.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde_json::{Value, json};

use crate::count;
use crate::fake::{Cover, Fake, Trouble, track_id};
use crate::rig::{Rig, TUNING, track};

/// Starts like a JPEG: the daemon does not decode it.
const JPEG: &[u8] = b"\xff\xd8\xff\xe0 a cover";

fn image(body: &[u8]) -> Cover {
    Cover {
        status: 200,
        mime: "image/jpeg",
        body: body.into(),
    }
}

/// Album `a` with two tracks and this cover, playing.
async fn playing(cover: Option<Cover>, config: &str, call: Duration) -> Rig {
    let fake = Fake::default();
    fake.world().tracks = vec![track(1, "a", 1, 5000), track(2, "a", 2, 5000)];
    fake.world()
        .covers
        .extend(cover.map(|cover| ("a".into(), cover)));
    let tuning = tagave_daemon::Tuning { call, ..TUNING };
    let rig = Rig::join(fake, config, tuning).await;
    rig.play_album("a").await;
    rig
}

async fn with(cover: Cover) -> Rig {
    playing(Some(cover), "", TUNING.call).await
}

async fn path(rig: &Rig, n: u32) -> Value {
    let data = rig.ok("cover", json!({ "track": track_id(n) })).await;
    data["path"].clone()
}

async fn file(rig: &Rig) -> PathBuf {
    path(rig, 1).await.as_str().expect("a cover").into()
}

fn asked(rig: &Rig) -> usize {
    let world = rig.fake.world();
    let covers = world
        .calls
        .iter()
        .filter(|(path, _)| path.contains("/images/"));
    covers.count()
}

fn in_cache(rig: &Rig) -> Vec<String> {
    let files = fs::read_dir(rig.dir.path().join("cache"));
    let files = files.into_iter().flatten().map(|file| file.unwrap());
    files
        .map(|file| file.file_name().into_string().unwrap())
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn one_file_for_the_album() {
    let rig = with(image(JPEG)).await;
    let file = file(&rig).await;
    assert_eq!(fs::read(&file).unwrap(), JPEG);
    assert_eq!(file.parent(), Some(&*rig.dir.path().join("cache")));
    let mode = fs::metadata(&file).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600);
    assert_eq!(path(&rig, 2).await, json!(file));
    assert_eq!((asked(&rig), in_cache(&rig).len()), (1, 1));
    let unknown = json!({ "track": track_id(9) });
    assert_eq!(rig.code("cover", unknown).await, "not_found");
    assert_eq!(rig.code("cover", json!({})).await, "bad_args");
}

#[tokio::test(flavor = "multi_thread")]
async fn no_cover() {
    let rig = playing(None, "", TUNING.call).await;
    assert_eq!(path(&rig, 1).await, Value::Null);
    assert_eq!(asked(&rig), 0);
    let large = [JPEG, &vec![0; 2 << 20]].concat();
    let placeholder = Cover {
        mime: "image/svg+xml",
        ..image(b"<svg/>")
    };
    let gone = Cover {
        status: 404,
        mime: "application/json",
        body: br#"{"title":"Not Found","status":404,"detail":"No cover for this album"}"#.into(),
    };
    for cover in [image(&large), image(b""), placeholder, gone] {
        let rig = with(cover).await;
        assert_eq!(path(&rig, 1).await, Value::Null);
        assert_eq!(in_cache(&rig), [""; 0]);
    }
}

/// The server names the address; the sign-in goes nowhere else.
#[tokio::test(flavor = "multi_thread")]
async fn never_from_another_server() {
    let other = Fake::default();
    other.world().covers.insert("a".into(), image(JPEG));
    let address = other.serve().await;
    let rig = with(Cover {
        status: 302,
        ..image(JPEG)
    })
    .await;
    rig.fake.world().cover_url = Some(format!("{address}api/v1/images/album/a"));
    rig.play_album("a").await;
    assert_eq!(
        rig.code("cover", json!({ "track": track_id(1) })).await,
        "server"
    );
    assert!(other.world().calls.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_day_old_one_is_fetched_again() {
    let rig = with(image(JPEG)).await;
    let first = file(&rig).await;
    let age = |path: &Path| {
        let day = SystemTime::now() - Duration::from_secs(25 * 3600);
        let file = fs::File::options().write(true).open(path).unwrap();
        file.set_modified(day).unwrap();
    };
    let new = [JPEG, b" 2"].concat();
    rig.fake.world().covers.insert("a".into(), image(&new));
    age(&first);
    assert_eq!(fs::read(file(&rig).await).unwrap(), new);
    // the old one will do while the server fails
    age(&first);
    let broken = Cover {
        status: 503,
        ..image(b"")
    };
    rig.fake.world().covers.insert("a".into(), broken);
    assert_eq!(fs::read(file(&rig).await).unwrap(), new);
    assert_eq!(asked(&rig), 3);
}

/// Both audio streams are open, and the server does not send the cover.
#[tokio::test(flavor = "multi_thread")]
async fn the_audio_does_not_wait_for_it() {
    let silent = Cover {
        status: 0,
        ..image(JPEG)
    };
    let fake = Fake::default();
    fake.world().tracks = vec![track(1, "a", 1, 20_000), track(2, "a", 2, 60_000)];
    fake.world().covers.insert("a".into(), silent);
    // each track's stream stops, and stays open: the first after 14 s of
    // audio, the second after 3 s
    let quiet = |after| Trouble {
        quiet_after: Some(after),
        ..Trouble::default()
    };
    let open = Trouble::default();
    fake.world().trouble = vec![open, quiet(450_000), open, quiet(100_000)];
    let tuning = tagave_daemon::Tuning {
        call: Duration::from_millis(700),
        stall: Duration::from_secs(60),
        ..TUNING
    };
    let rig = Rig::join(fake, "", tuning).await;
    rig.play_album("a").await;
    // the second track loads 10 s before the first one ends
    rig.hear(10_500).await;
    crate::rig::until(|| rig.fake.world().streaming == 2).await;
    let args = json!({ "track": track_id(1) });
    let mut client = rig.client().await;
    let cover = client.call("cover", args.clone());
    let heard = rig.hear(1000);
    tokio::pin!(cover, heard);
    let heard = tokio::select! {
        heard = &mut heard => heard,
        _ = &mut cover => panic!("the audio waited for the cover"),
    };
    assert_eq!(cover.await.unwrap_err().0, "server");
    let first = count(heard[0]);
    for (i, frame) in heard.iter().enumerate() {
        assert_eq!(count(*frame), first + i as i32, "frame {i}");
    }
    // and the cover does not wait for the audio
    assert_eq!(rig.fake.world().streaming, 2);
    rig.fake.world().covers.insert("a".into(), image(JPEG));
    let cover = rig.ok("cover", args).await;
    assert!(cover["path"].is_string());
}

/// A cover makes room among the covers, never among the audio.
/// Audio that fills the cache leaves covers an eighth of it: the oldest audio
/// makes room, and the newest audio stays.
#[tokio::test(flavor = "multi_thread")]
async fn covers_have_a_share_of_the_cache() {
    let cache = |rig: &Rig, name: &str, size: usize, age: u64| {
        let path = rig.dir.path().join("cache").join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, vec![0; size]).unwrap();
        let then = SystemTime::now() - Duration::from_secs(age);
        let file = fs::File::options().write(true).open(path).unwrap();
        file.set_modified(then).unwrap();
    };
    let size = |rig: &Rig| -> u64 {
        let folder = fs::read_dir(rig.dir.path().join("cache")).unwrap();
        folder
            .map(|file| file.unwrap().metadata().unwrap().len())
            .sum()
    };
    let rig = playing(Some(image(JPEG)), "cache_max = \"8000B\"", TUNING.call).await;
    cache(&rig, "old.opus", 3900, 400);
    cache(&rig, "new.opus", 3900, 300);
    cache(&rig, "1.jpg", 600, 500);
    cache(&rig, "2.jpg", 400, 100);
    cache(&rig, "3.jpg", 500, 90);
    let kept = file(&rig).await;
    let mut left = in_cache(&rig);
    left.sort();
    let mut wanted = [
        kept.file_name().unwrap().to_str().unwrap(),
        "2.jpg",
        "3.jpg",
        "new.opus",
    ];
    wanted.sort();
    assert_eq!(left, wanted);
    assert!(size(&rig) <= 8000);

    // one that is larger than the share is not kept
    let rig = playing(Some(image(JPEG)), "cache_max = \"80B\"", TUNING.call).await;
    assert_eq!(path(&rig, 1).await, Value::Null);
    assert!(!in_cache(&rig).iter().any(|name| name.ends_with(".jpg")));
}
