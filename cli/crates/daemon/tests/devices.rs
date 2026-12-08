//! The daemon as one of the person's devices, against the fake server's
//! devices and queue. Browsers are played by the test.

// tests/local.rs uses the rest of it
#[allow(dead_code)]
mod fake;
#[path = "suite/handoff.rs"]
mod handoff;
#[path = "suite/held.rs"]
mod held;
#[path = "suite/outage.rs"]
mod outage;
#[allow(dead_code)]
mod rig;
#[path = "suite/shared.rs"]
mod shared;
#[path = "suite/steer.rs"]
mod steer;

use std::sync::MutexGuard;
use std::time::Duration;

use rig::{Rig, TUNING, track, until};
use serde_json::{Value, json};
use tagave_daemon::Tuning;

const KITCHEN: &str = "kitchen-1";
const PHONE: &str = "phone-001";
/// This terminal.
const DESK: &str = "desk-0001";

/// Two-minute tracks: 1 to 3 on album `a`, 4 and 5 on `b`.
fn tracks() -> Vec<fake::Track> {
    let long = |n, album, no| track(n, album, no, 120_000);
    vec![
        long(1, "a", 1),
        long(2, "a", 2),
        long(3, "a", 3),
        long(4, "b", 1),
        long(5, "b", 2),
    ]
}

async fn desk() -> Rig {
    desk_with(TUNING).await
}

async fn desk_with(tuning: Tuning) -> Rig {
    let fake = fake::Fake::default();
    fake.world().tracks = tracks();
    terminal(&fake, DESK, "Desk", tuning).await
}

/// A terminal that is online and knows the queue.
async fn terminal(fake: &fake::Fake, id: &str, name: &str, tuning: Tuning) -> Rig {
    let config = format!("device_id = \"{id}\"\nname = \"{name}\"");
    let rig = Rig::join(fake.clone(), &config, tuning).await;
    rig.ok("devices.list", json!({})).await;
    until(|| presence(&rig).devices.iter().any(|(other, _)| other == id)).await;
    rig
}

struct Guard<'a>(MutexGuard<'a, fake::World>);

impl std::ops::Deref for Guard<'_> {
    type Target = fake::presence::Presence;
    fn deref(&self) -> &Self::Target {
        &self.0.presence
    }
}

impl std::ops::DerefMut for Guard<'_> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.0.presence
    }
}

fn presence(rig: &Rig) -> Guard<'_> {
    Guard(rig.fake.world())
}

/// `Desk 1 playing`: the device, the track's number and the state.
async fn status(rig: &Rig) -> String {
    let status = rig.ok("status", json!({})).await;
    let track = status["track"]["title"].as_str().unwrap_or("Track -");
    format!(
        "{} {} {}",
        status["device"]["name"].as_str().unwrap(),
        track.trim_start_matches("Track "),
        status["state"].as_str().unwrap()
    )
}

async fn shows(rig: &Rig, wanted: &str) {
    let mut now = String::new();
    for _ in 0..2000 {
        now = status(rig).await;
        if now == wanted {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("{now}, not {wanted}");
}

/// The tracks in the queue, the current one in brackets, and the revision.
async fn queue(rig: &Rig) -> (String, u64) {
    let queue = rig.ok("queue.list", json!({})).await;
    let items = queue["items"].as_array().unwrap().iter().enumerate();
    let items = items.map(|(at, track)| {
        let n = track["title"].as_str().unwrap().replace("Track ", "");
        if queue["index"] == at {
            format!("[{n}]")
        } else {
            n
        }
    });
    let items: Vec<_> = items.collect();
    (items.join(" "), queue["revision"].as_u64().unwrap())
}

/// A browser that does nothing, once this terminal knows it.
async fn joins(rig: &Rig, device: &str) {
    presence(rig).browser(device, None, false, 0);
    listed(rig, device).await;
}

async fn listed(rig: &Rig, device: &str) {
    for _ in 0..1000 {
        let list = rig.ok("devices.list", json!({})).await;
        if list.to_string().contains(device) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("{device} is not listed");
}

async fn until_queue(rig: &Rig, wanted: &str) {
    let mut now = String::new();
    for _ in 0..1000 {
        now = queue(rig).await.0;
        if now == wanted {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("{now}, not {wanted}");
}

/// Whose queue the server has, and the tracks in it.
fn kept(rig: &Rig) -> String {
    let queue = presence(rig).queue.clone().expect("a queue");
    let n = |item: &Value| {
        item["id"]
            .as_str()
            .unwrap()
            .rsplit('-')
            .next()
            .unwrap()
            .parse()
    };
    let items: Vec<u32> = queue.items.iter().map(|item| n(item).unwrap()).collect();
    format!("{} {items:?}", queue.device)
}

async fn until_kept(rig: &Rig, wanted: &str) {
    for _ in 0..1000 {
        if presence(rig).queue.is_some() && kept(rig) == wanted {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("{}, not {wanted}", kept(rig));
}

async fn silent(rig: &Rig) -> bool {
    rig.hear(100).await;
    rig.hear(50).await.iter().all(|frame| *frame == (0.0, 0.0))
}

/// The track that sounds.
async fn heard(rig: &Rig) -> i32 {
    let heard = rig.hear(300).await;
    (heard[heard.len() - 1].1 * 32768.0 / 100.0).round() as i32
}

/// This terminal has the queue, and the server knows.
async fn plays(rig: &Rig, album: &str) {
    rig.play_album(album).await;
    owns(rig, DESK).await;
    rig.hear(100).await;
}

async fn owns(rig: &Rig, device: &str) {
    until(|| {
        let presence = presence(rig);
        presence.queue.as_ref().is_some_and(|q| q.device == device)
    })
    .await;
}

/// The kitchen's browser plays track `n` of these.
fn kitchen_plays(rig: &Rig, tracks: &[u32], index: usize) {
    let mut presence = presence(rig);
    presence.writes_as(KITCHEN, "play", tracks, index as i64);
    presence.browser(KITCHEN, Some((tracks[index], index as i64)), true, 1000);
}

fn modes(rig: &Rig) -> Vec<String> {
    let writes = presence(rig).writes.clone();
    let mode = |write: &Value| write["mode"].as_str().unwrap().to_owned();
    writes.iter().map(mode).collect()
}
