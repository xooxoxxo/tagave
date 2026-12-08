//! Every command through the real program, against the daemon's fake server.
//! Most talk to a daemon in this process; `start` and `login` start their own.

// `TAGAVE_TEST` works only in a debug build: without it a test would use the
// person's own keychain and sound.
#![cfg(debug_assertions)]

#[path = "../../daemon/tests/fake/mod.rs"]
#[allow(dead_code)]
mod fake;
#[path = "suite/login.rs"]
mod login;
#[path = "suite/logout.rs"]
mod logout;
#[path = "suite/output.rs"]
mod output;
#[path = "suite/play.rs"]
mod play;
#[path = "../../daemon/tests/rig/mod.rs"]
#[allow(dead_code)]
mod rig;
#[path = "suite/screen.rs"]
mod screen;
#[path = "suite/start.rs"]
mod start;
mod term;

use std::time::Duration;

use fake::{Fake, album_hit};
use rig::{Rig, TUNING, track, until};
use serde_json::{Value, json};
use term::{Out, command, finish};

const KITCHEN: &str = "kitchen-1";

/// A signed-in terminal called Desk. Album `a` has tracks 1 and 2, `b` has 3.
async fn desk() -> Rig {
    let fake = Fake::default();
    fake.world().tracks = vec![
        track(1, "a", 1, 185_000),
        track(2, "a", 2, 60_000),
        track(3, "b", 1, 60_000),
    ];
    fake.world().albums = vec![
        album_hit("b", "Kind of Blue", "Ada", 2, 2),
        album_hit("a", "Almost Blue", "Ada", 2, 2),
    ];
    fake.world().playlists = Some(vec![("2".into(), "Work".into())]);
    let home = term::home();
    let paths = term::paths(home.path());
    let config = "name = \"Desk\"\ndevice_id = \"desk-0001\"";
    let rig = Rig::at(home, paths, fake, config, TUNING).await;
    let server = rig.ok("config.get", json!({ "key": "server" })).await;
    term::sign_in(rig.dir.path(), &[server["value"].as_str().unwrap()]);
    rig.ok("devices.list", json!({})).await;
    rig
}

/// Desk with album `a` playing.
async fn playing() -> Rig {
    let rig = desk().await;
    tagave(&rig, "play album a almost --first").await.says("");
    rig
}

/// `args` split at the blanks.
async fn tagave(rig: &Rig, args: &str) -> Out {
    let args: Vec<_> = args.split_whitespace().collect();
    finish(command(rig.dir.path(), &args), "").await
}

/// What `--json` prints: one line.
async fn data(rig: &Rig, args: &str) -> Value {
    let out = tagave(rig, args).await;
    assert_eq!((out.code, &*out.err), (0, ""), "{args}");
    assert_eq!(out.out.matches('\n').count(), 1, "{args}");
    serde_json::from_str(&out.out).unwrap()
}

/// The tracks in the queue, and which one plays.
async fn queue(rig: &Rig) -> String {
    let queue = rig.ok("queue.list", json!({})).await;
    let items = queue["items"].as_array().unwrap().iter();
    let titles: Vec<_> = items.map(|row| row["title"].as_str().unwrap()).collect();
    format!("{} at {}", titles.join(" "), queue["index"]).replace("Track ", "")
}

/// Another of the person's devices comes online.
async fn joins(rig: &Rig, device: &str) {
    rig.fake.world().presence.browser(device, None, false, 0);
    listed(rig, device, true).await;
}

/// And goes.
async fn leaves(rig: &Rig, device: &str) {
    rig.fake.world().presence.offline(device);
    listed(rig, device, false).await;
}

async fn listed(rig: &Rig, device: &str, online: bool) {
    for _ in 0..1000 {
        let list = rig.ok("devices.list", json!({})).await;
        let mut rows = list["devices"].as_array().unwrap().iter();
        if rows.any(|row| row["id"] == device && row["online"] == online) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("{device:?} is not listed, online {online}");
}
