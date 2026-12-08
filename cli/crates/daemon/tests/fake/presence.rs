//! The person's devices, their shared queue and the event stream: what
//! playerDevices.ts, playerPresence.ts and playQueue.ts do (cli-server
//! 69a98e90), without the throttle and the database.

use std::collections::HashMap;
use std::time::Instant;

use axum::body::{Body, Bytes};
use axum::extract::{Path, State};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};
use tokio::sync::mpsc::{UnboundedSender, unbounded_channel};

use super::{Fake, Json, World, problem, track_id};

pub struct Device {
    pub state: Value,
    seen: Instant,
    pub online: bool,
}

/// `player_queue_state`.
#[derive(Clone)]
pub struct Queue {
    /// `id` and `origin` of each entry.
    pub items: Vec<Value>,
    pub context: Value,
    pub index: i64,
    pub position_ms: u64,
    pub device: String,
    pub revision: u64,
}

#[derive(Default)]
pub struct Presence {
    pub devices: Vec<(String, Device)>,
    pub queue: Option<Queue>,
    /// The device that plays, and the revision that made it so.
    active: Option<(String, u64)>,
    streams: Vec<UnboundedSender<String>>,
    /// Every heartbeat, command, queue write and handoff.
    pub beats: Vec<Value>,
    pub commands: Vec<Value>,
    pub writes: Vec<Value>,
    pub handoffs: Vec<Value>,
    pub left: Vec<String>,
    /// Queue reads so far.
    pub reads: usize,
    /// So many of the next reads find the queue as it is now, and answer only
    /// once this is 0 again.
    pub hold_reads: usize,
    /// Holds back the answers to queue writes, after they are done.
    pub hold_writes: bool,
    /// What a device does when it is handed the queue: `playing` or `blocked`.
    pub answers: HashMap<String, &'static str>,
    /// The streams are not told of writes.
    pub quietly: bool,
    /// Connections are closed without an answer.
    pub away: bool,
    /// When the event stream was asked for.
    pub opened: Vec<Instant>,
    /// Tracks that left the library.
    pub gone: Vec<u32>,
}

impl Presence {
    fn send(&mut self, event: &str, data: &Value) {
        let frame = format!("event: {event}\ndata: {data}\n\n");
        self.streams
            .retain(|stream| stream.send(frame.clone()).is_ok());
    }

    fn snapshot(&self) -> Value {
        let devices = self.devices.iter().map(|(_, device)| {
            let mut view = device.state.clone();
            view["online"] = json!(device.online);
            view["playing"] = json!(device.online && view["playing"] == true);
            view["ageMs"] = json!(device.seen.elapsed().as_millis() as u64);
            view
        });
        let active = self.active.as_ref();
        let active = active.map(|(id, revision)| json!({ "deviceId": id, "revision": revision }));
        json!({ "devices": devices.collect::<Vec<_>>(), "active": active })
    }

    pub fn tell_devices(&mut self) {
        let snapshot = self.snapshot();
        self.send("devices", &snapshot);
    }

    /// A state arrives, as from `PUT /me/player/device`.
    pub fn state(&mut self, state: Value) {
        let id = state["deviceId"].as_str().unwrap().to_owned();
        self.devices.retain(|(other, _)| *other != id);
        let device = Device {
            state,
            seen: Instant::now(),
            online: true,
        };
        self.devices.push((id, device));
        self.devices
            .sort_by_key(|(_, d)| d.state["name"].to_string());
        self.tell_devices();
    }

    /// A browser's state: track `n` at `index`, or none.
    pub fn browser(&mut self, id: &str, track: Option<(u32, i64)>, playing: bool, at_ms: u64) {
        let name = match id {
            "kitchen-1" => "Kitchen",
            "phone-001" => "Phone",
            other => other,
        };
        let summary = track.map(|(n, _)| {
            json!({ "localTrackId": track_id(n), "title": format!("Track {n}"), "artist": "Ada",
                "album": "a", "albumId": "a", "coverUrl": null, "durationMs": 600_000 })
        });
        let state = json!({ "deviceId": id, "name": name, "track": summary,
            "index": track.map_or(-1, |(_, index)| index), "positionMs": at_ms, "playing": playing,
            "blocked": false, "volume": 0.5, "hidden": false, "casting": null, "kind": "browser" });
        self.state(state);
    }

    pub fn offline(&mut self, id: &str) {
        for (_, device) in self.devices.iter_mut().filter(|(other, _)| other == id) {
            device.online = false;
        }
        self.tell_devices();
    }

    fn is_online(&self, id: &str) -> bool {
        self.devices
            .iter()
            .any(|(other, d)| other == id && d.online)
    }

    /// `writeQueue`, and its event. `None` is a 409.
    pub fn write(&mut self, body: &Value) -> Option<u64> {
        let mode = body["mode"].as_str().unwrap();
        let device = body["deviceId"].as_str().unwrap();
        let mut new = Queue {
            items: body["items"].as_array().unwrap().clone(),
            context: body["context"].clone(),
            index: body["index"].as_i64().unwrap(),
            position_ms: body["positionMs"].as_u64().unwrap(),
            device: device.into(),
            revision: 1,
        };
        if let Some(old) = &self.queue {
            let fresh = body["revision"].as_u64().is_none_or(|r| r == old.revision);
            match mode {
                "play" => {}
                "save" if fresh && old.device == device => {}
                "edit" if fresh => {
                    new.position_ms = old.position_ms;
                    new.device = old.device.clone();
                }
                _ => return None,
            }
            new.revision = old.revision + 1;
        }
        let (device, revision) = (new.device.clone(), new.revision);
        self.queue = Some(new);
        let moved = self.active.as_ref().is_none_or(|(id, _)| *id != device);
        if self.active.as_ref().is_none_or(|(_, old)| revision >= *old) {
            self.active = Some((device.clone(), revision));
        }
        let event = json!({ "deviceId": device, "revision": revision, "mode": mode });
        if self.quietly {
            return Some(revision);
        }
        self.send("queue", &event);
        if moved {
            self.tell_devices();
        }
        Some(revision)
    }

    /// A browser writes these tracks.
    pub fn writes_as(&mut self, device: &str, mode: &str, tracks: &[u32], index: i64) -> u64 {
        let item = |n: &u32| json!({ "id": track_id(*n), "origin": "context" });
        let items: Vec<_> = tracks.iter().map(item).collect();
        let body = json!({ "items": items, "context": null, "index": index, "positionMs": 0,
            "deviceId": device, "mode": mode });
        self.write(&body).expect("written")
    }

    pub fn clear(&mut self) {
        self.queue = None;
        self.active = None;
        let event = json!({ "deviceId": null, "revision": 0, "mode": "clear" });
        self.send("queue", &event);
        self.tell_devices();
    }

    /// A command reaches the devices; `revision` is the server's own handoff.
    pub fn command(&mut self, to: &str, action: &str, value: Value, index: Value) {
        self.command_at(to, action, value, index, None);
    }

    fn command_at(&mut self, to: &str, action: &str, value: Value, index: Value, at: Option<u64>) {
        let mut event = json!({ "to": to, "from": null, "action": action, "value": value.clone(),
            "index": index.clone() });
        if let Some(revision) = at {
            event["revision"] = json!(revision);
        }
        self.send("command", &event);
        let Some(answer) = self.answers.get(to).filter(|_| action == "transfer") else {
            return;
        };
        let (answer, index) = (*answer, index.as_i64().unwrap());
        let item = &self.queue.as_ref().unwrap().items[index as usize];
        let n = item["id"].as_str().unwrap().rsplit('-').next();
        let track = (n.unwrap().parse().unwrap(), index);
        let ms = (value.as_f64().unwrap() * 1000.0) as u64;
        self.browser(to, Some(track), answer == "playing", ms);
        let device = self.devices.iter_mut().find(|(id, _)| id == to).unwrap();
        device.1.state["blocked"] = json!(answer == "blocked");
        self.tell_devices();
    }

    /// `POST /me/player/handoff` for an online device. Returns the revision.
    pub fn hand(&mut self, device: &str, tracks: &[u32], index: i64, at_ms: u64) -> u64 {
        let item = |n: &u32| json!({ "id": track_id(*n), "origin": "context" });
        let items: Vec<_> = tracks.iter().map(item).collect();
        self.hand_items(device, &json!(items), &Value::Null, index, at_ms)
    }

    fn hand_items(
        &mut self,
        device: &str,
        items: &Value,
        context: &Value,
        index: i64,
        at_ms: u64,
    ) -> u64 {
        let body = json!({ "items": items, "context": context, "index": index, "positionMs": at_ms,
            "deviceId": device, "mode": "play" });
        let revision = self.write(&body).unwrap();
        let value = json!(at_ms as f64 / 1000.0);
        self.command_at(device, "transfer", value, json!(index), Some(revision));
        revision
    }

    /// The command of an earlier handoff, after a newer write.
    pub fn late_transfer(&mut self, device: &str, revision: u64) {
        self.command_at(device, "transfer", json!(0), json!(0), Some(revision));
    }

    pub fn drop_streams(&mut self) {
        self.streams.clear();
    }

    /// The server goes away: the streams end, and nothing is answered.
    pub fn go_away(&mut self) {
        self.away = true;
        self.streams.clear();
    }
}

/// `readQueue`: tracks that left the library drop out, and the index follows.
fn view(world: &World) -> Value {
    let Some(queue) = &world.presence.queue else {
        return json!({ "items": [], "context": null, "index": -1, "positionMs": 0,
            "deviceId": null, "revision": 0, "updatedAt": null });
    };
    let (mut items, mut index, mut place) = (Vec::new(), -1, queue.position_ms);
    for (at, item) in queue.items.iter().enumerate() {
        let mut tracks = world.tracks.iter();
        let track = tracks.find(|track| json!(track_id(track.n)) == item["id"]);
        let Some(track) = track.filter(|track| !world.presence.gone.contains(&track.n)) else {
            continue;
        };
        if at as i64 == queue.index {
            index = items.len() as i64;
        }
        let mut entry = track.json();
        entry["origin"] = item["origin"].clone();
        items.push(entry);
    }
    if index < 0 && queue.index >= 0 {
        index = queue.index.min(items.len() as i64 - 1);
        place = 0;
    }
    json!({ "items": items, "context": queue.context, "index": index, "positionMs": place,
        "deviceId": queue.device, "revision": queue.revision, "updatedAt": "2026-12-08T00:00:00Z" })
}

pub async fn read_queue(State(fake): State<Fake>) -> Json<Value> {
    let (view, held) = {
        let mut world = fake.world();
        world.presence.reads += 1;
        let held = world.presence.hold_reads > 0;
        (view(&world), held)
    };
    while held && fake.world().presence.hold_reads > 0 {
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;
    }
    Json(view)
}

pub async fn write_queue(State(fake): State<Fake>, Json(body): Json<Value>) -> Response {
    let written = {
        let mut world = fake.world();
        world.presence.writes.push(body.clone());
        world.presence.write(&body)
    };
    while fake.world().presence.hold_writes {
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;
    }
    match written {
        Some(revision) => Json(json!({ "updatedAt": "x", "revision": revision })).into_response(),
        None => problem(409, "Conflict", "The queue changed on another device."),
    }
}

pub async fn delete_queue(State(fake): State<Fake>) -> Json<Value> {
    fake.world().presence.clear();
    Json(json!({ "ok": true }))
}

pub async fn heartbeat(State(fake): State<Fake>, Json(body): Json<Value>) -> Json<Value> {
    let mut world = fake.world();
    world.presence.beats.push(body.clone());
    world.presence.state(body);
    Json(json!({ "ok": true }))
}

pub async fn leave(State(fake): State<Fake>, Path(id): Path<String>) -> Json<Value> {
    let mut world = fake.world();
    world.presence.offline(&id);
    world.presence.left.push(id);
    Json(json!({ "ok": true }))
}

pub async fn command(State(fake): State<Fake>, Json(body): Json<Value>) -> Response {
    let mut world = fake.world();
    let to = body["deviceId"].as_str().unwrap().to_owned();
    if !world.presence.is_online(&to) {
        return problem(404, "Not Found", "That device is not online");
    }
    world.presence.commands.push(body.clone());
    let action = body["action"].as_str().unwrap();
    let (value, index) = (body["value"].clone(), body["index"].clone());
    world.presence.command(&to, action, value, index);
    Json(json!({ "ok": true })).into_response()
}

pub async fn handoff(State(fake): State<Fake>, Json(body): Json<Value>) -> Response {
    let mut world = fake.world();
    let to = body["deviceId"].as_str().unwrap().to_owned();
    if !world.presence.is_online(&to) {
        return problem(404, "Not Found", "That device is not online");
    }
    if world.no_player {
        return problem(502, "Bad Gateway", "The player did not answer");
    }
    let here = |item: &Value| {
        let mut tracks = world.tracks.iter();
        let track = tracks.find(|track| json!(track_id(track.n)) == item["id"]);
        track.is_some_and(|track| !world.presence.gone.contains(&track.n))
    };
    if !body["items"].as_array().unwrap().iter().any(here) {
        let why = "items: none of these tracks is in the library";
        return problem(400, "Bad Request", why);
    }
    world.presence.handoffs.push(body.clone());
    let (index, at_ms) = (body["index"].as_i64(), body["positionMs"].as_u64());
    let revision = world.presence.hand_items(
        &to,
        &body["items"],
        &body["context"],
        index.unwrap(),
        at_ms.unwrap(),
    );
    Json(json!({ "revision": revision })).into_response()
}

pub async fn events(State(fake): State<Fake>) -> Response {
    let (to, mut frames) = unbounded_channel::<String>();
    {
        let mut world = fake.world();
        let presence = &mut world.presence;
        let row = presence.queue.as_ref();
        presence.active = row.map(|queue| (queue.device.clone(), queue.revision));
        let _ = to.send("event: hello\ndata: {}\n\n".into());
        let devices = presence.snapshot();
        let _ = to.send(format!("event: devices\ndata: {devices}\n\n"));
        presence.streams.push(to);
    }
    let body = Body::from_stream(futures_util::stream::poll_fn(move |cx| {
        let frame = frames.poll_recv(cx);
        frame.map(|frame| frame.map(|frame| Ok::<_, &'static str>(Bytes::from(frame))))
    }));
    ([("content-type", "text/event-stream")], body).into_response()
}
