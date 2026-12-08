//! The screen's connections to the daemon, each on a thread of its own, so
//! nothing waits on the drawing loop.
//!
//! - **Events:** one connection that is subscribed. When the daemon stops it
//!   says so, and looks for the daemon every half second; it starts one only
//!   the first time, as every command does.
//! - **Lanes:** commands in order, on one connection each: steering and queue
//!   edits on one, reads on another, covers on a third. What waits for the
//!   server (playing, moving the music, searching, the devices) gets a
//!   connection of its own, as a command on the command line does.

use std::path::Path;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, Sender, SyncSender, TrySendError, sync_channel};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde_json::Value;
use tagave_proto::{
    Command, ConfigGetArgs, CoverArgs, CoverData, ErrorBody, ErrorCode, EventBody, EventName,
    SubscribeArgs,
};

use super::Msg;
use super::app::{Request, Settings, To};
use super::art::{self, Cover};
use super::theme::Colours;
use crate::client::Client;

/// How often a daemon that stopped is looked for.
const LOOK: Duration = Duration::from_millis(500);
/// Commands that wait in a lane; more are dropped.
const WAITING: usize = 16;
/// Connections of their own at once.
const ALONE: usize = 4;

/// The events the screen shows.
const EVENTS: [EventName; 4] = [
    EventName::State,
    EventName::Queue,
    EventName::Devices,
    EventName::Error,
];

/// What the daemon said, for the drawing loop.
pub enum Heard {
    /// Subscribed; read everything again.
    Up,
    /// The daemon is not there, and why.
    Down(String),
    Event(EventBody),
    Reply(To, Result<Value, ErrorBody>),
    Settings(Settings),
    Cover(String, Option<Arc<Cover>>),
}

#[derive(Clone)]
pub struct Link {
    steer: SyncSender<Request>,
    read: SyncSender<Request>,
    cover: Arc<Mutex<Option<Request>>>,
    cover_wake: SyncSender<()>,
    tx: Sender<Msg>,
    alone: Arc<AtomicUsize>,
}

impl Link {
    pub fn start(tx: Sender<Msg>) -> Self {
        // counts the connections to a daemon: a lane drops its own when this
        // moves on
        let generation = Arc::new(AtomicU64::new(0));
        let (cover_wake, woken) = sync_channel(1);
        let link = Self {
            steer: lane(&tx, &generation, "steer"),
            read: lane(&tx, &generation, "read"),
            cover: Arc::default(),
            cover_wake,
            tx: tx.clone(),
            alone: Arc::default(),
        };
        let (latest, generation_) = (link.cover.clone(), generation.clone());
        let to = tx.clone();
        super::spawn("tagave-cover", &tx, move || {
            covers(&latest, &woken, &to, &generation_)
        });
        let to = tx.clone();
        super::spawn("tagave-events", &tx, move || events(&to, &generation));
        link
    }

    /// False when it had to be dropped.
    pub fn send(&self, request: Request) -> bool {
        match request.to {
            To::Steer | To::Edit | To::Layout => queued(&self.steer, request),
            To::Status(_) | To::Queue | To::Settings => queued(&self.read, request),
            To::Cover(_) => {
                // only the newest one is wanted
                *self.cover.lock().unwrap_or_else(|p| p.into_inner()) = Some(request);
                let _ = self.cover_wake.try_send(());
                true
            }
            To::Go | To::Find(_) | To::Devices(_) => self.alone(request),
        }
    }

    fn alone(&self, request: Request) -> bool {
        if self.alone.fetch_add(1, Ordering::AcqRel) >= ALONE {
            self.alone.fetch_sub(1, Ordering::AcqRel);
            return false;
        }
        let (tx, alone) = (self.tx.clone(), self.alone.clone());
        let reply_to = self.tx.clone();
        super::spawn("tagave-call", &reply_to, move || {
            let answer = match Client::running_quietly() {
                Ok(Some(mut client)) => client.call(&request.command),
                _ => Err(stopped()),
            };
            alone.fetch_sub(1, Ordering::AcqRel);
            let _ = tx.send(Msg::Heard(Heard::Reply(request.to, answer)));
        });
        true
    }
}

fn queued(lane: &SyncSender<Request>, request: Request) -> bool {
    !matches!(lane.try_send(request), Err(TrySendError::Full(_)))
}

fn stopped() -> ErrorBody {
    ErrorBody::new(ErrorCode::Unknown, "The player stopped")
}

/// A connection that is dropped when the daemon it belongs to is gone.
struct Lane {
    client: Option<(u64, Client)>,
    generation: Arc<AtomicU64>,
}

impl Lane {
    fn call(&mut self, command: &Command) -> Result<Value, ErrorBody> {
        let now = self.generation.load(Ordering::Acquire);
        if self.client.as_ref().is_none_or(|(of, _)| *of != now) {
            self.client = Client::running_quietly().ok().flatten().map(|c| (now, c));
        }
        let Some((_, client)) = &mut self.client else {
            return Err(stopped());
        };
        let answer = client.call(command);
        if answer
            .as_ref()
            .is_err_and(|err| err.code == ErrorCode::Unknown)
        {
            self.client = None;
        }
        answer
    }
}

fn lane(tx: &Sender<Msg>, generation: &Arc<AtomicU64>, name: &str) -> SyncSender<Request> {
    let (lane_tx, requests) = sync_channel::<Request>(WAITING);
    let (tx, generation) = (tx.clone(), generation.clone());
    let reply_to = tx.clone();
    super::spawn(&format!("tagave-{name}"), &reply_to, move || {
        let mut lane = Lane {
            client: None,
            generation,
        };
        for request in requests {
            let heard = match request.to {
                To::Settings => Heard::Settings(settings(&mut lane)),
                to => Heard::Reply(to, lane.call(&request.command)),
            };
            if tx.send(Msg::Heard(heard)).is_err() {
                return;
            }
        }
    });
    lane_tx
}

/// What the screen reads from the config.
fn settings(lane: &mut Lane) -> Settings {
    let mut get = |key: &str| {
        let command = Command::ConfigGet(ConfigGetArgs { key: key.into() });
        let value = lane.call(&command).ok();
        value.and_then(|value| value.get("value")?.as_str().map(String::from))
    };
    let keys = super::keys::Action::ALL.iter().filter_map(|action| {
        let name = action.name();
        get(&format!("keys.{name}")).map(|value| (name.to_owned(), value))
    });
    let keys = keys.collect();
    Settings {
        panes: get("layout").as_deref() == Some("panes"),
        keys,
        colours: Colours {
            accent: get("theme.accent"),
            dim: get("theme.dim"),
            bg: get("theme.bg"),
        },
    }
}

/// The newest cover asked for, fetched and decoded.
fn covers(
    latest: &Mutex<Option<Request>>,
    woken: &Receiver<()>,
    tx: &Sender<Msg>,
    generation: &Arc<AtomicU64>,
) {
    let mut lane = Lane {
        client: None,
        generation: generation.clone(),
    };
    while woken.recv().is_ok() {
        let Some(request) = latest.lock().unwrap_or_else(|p| p.into_inner()).take() else {
            continue;
        };
        let To::Cover(url) = request.to else { continue };
        let path = lane.call(&request.command).ok();
        let path = path.and_then(|data| serde_json::from_value::<CoverData>(data).ok());
        let cover = path
            .and_then(|data| data.path)
            .and_then(|path| art::read(Path::new(&path)));
        let heard = Heard::Cover(url, cover.map(Arc::new));
        if tx.send(Msg::Heard(heard)).is_err() {
            return;
        }
    }
}

/// The request for the cover of track `id`.
pub fn cover(url: String, id: String) -> Request {
    Request {
        to: To::Cover(url),
        command: Command::Cover(CoverArgs { track: id }),
    }
}

fn events(tx: &Sender<Msg>, generation: &AtomicU64) {
    let mut first = true;
    let mut told: Option<String> = None;
    loop {
        let found = if std::mem::take(&mut first) {
            Client::connect_quietly().map(Some)
        } else {
            Client::running_quietly()
        };
        let mut client = match found {
            Ok(Some(client)) => client,
            Ok(None) => {
                // why it did not start stays
                if told.is_none() {
                    down(tx, &mut told, "The player stopped");
                }
                thread::sleep(LOOK);
                continue;
            }
            Err(failure) => {
                down(tx, &mut told, &failure.text);
                thread::sleep(LOOK);
                continue;
            }
        };
        let subscribe = Command::Subscribe(SubscribeArgs::new(&EVENTS));
        if let Err(err) = client.call(&subscribe) {
            down(tx, &mut told, &err.message);
            thread::sleep(LOOK);
            continue;
        }
        told = None;
        generation.fetch_add(1, Ordering::AcqRel);
        if tx.send(Msg::Heard(Heard::Up)).is_err() {
            return;
        }
        while let Ok(Some(line)) = client.line(None) {
            let event = serde_json::from_str(&line).ok();
            let body = event.and_then(|event| EventBody::from_event(&event).ok().flatten());
            if let Some(body) = body
                && tx.send(Msg::Heard(Heard::Event(body))).is_err()
            {
                return;
            }
        }
        generation.fetch_add(1, Ordering::AcqRel);
        down(tx, &mut told, "The player stopped");
    }
}

/// Says it once.
fn down(tx: &Sender<Msg>, told: &mut Option<String>, why: &str) {
    if told.as_deref() != Some(why) {
        *told = Some(why.to_owned());
        let _ = tx.send(Msg::Heard(Heard::Down(why.to_owned())));
    }
}
