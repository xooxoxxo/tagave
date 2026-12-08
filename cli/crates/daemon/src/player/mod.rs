//! The player: one thread that owns the audio engine, the queue's place and
//! the play state.
//!
//! It takes messages ([`Msg`]) and, while the output is open, looks at the
//! engine every [`TICK`]. With the output closed it sleeps until a message
//! comes.
//!
//! - `commands`: what clients ask for.
//! - `decks`: opening the output, starts and seeks.
//! - `load`: loading tracks onto the decks.
//! - `handover`: the next track, gapless or crossfaded.
//! - `follow`: the engine's events, ends and failures.
//!
//! **The engine exists only while its output is open.** Closing the output
//! (60 s paused, a lost device, another output in the config) drops it, and
//! the next play opens a new one and loads the track again at its place. So
//! there is one way to come back, whatever the rate is then.
//!
//! **For C7.** Remote commands become [`Ask`]s sent here. The device state
//! comes from [`Player::status`], and [`Player::changed`] runs on each change.

mod commands;
mod decks;
mod follow;
mod handover;
mod load;

use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Arc, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde_json::Value;
use tagave_api::{PlayEvent, PlayEventKind};
use tagave_proto::{
    ErrorBody, EventBody, PlayState, QueueEvent, QueueJumpArgs, QueueMoveArgs, QueueRemoveArgs,
    SeekTo, Status, TrackEvent, TrackReason, VolTo,
};
use tokio::runtime::Handle;
use tokio::sync::oneshot;

use crate::clock::Clock;
use crate::config::Config;
use crate::fetch::Tuning;
use crate::hub::Hub;
use crate::items::Found;
use crate::loader::{LoadError, Loaded};
use crate::output::Audio;
use crate::queue::{Queue, view};
use crate::report::{MAX_MS, Reporter};
use crate::session::{Accounts, Session};
use crate::{DaemonError, SharedConfig, random};
use decks::{Live, Voice};
use handover::Join;

/// How often the engine's events are read while something plays.
const TICK: Duration = Duration::from_millis(20);
/// The same while paused with the output still open.
const PAUSED_TICK: Duration = Duration::from_millis(250);
/// Tracks in a row that may fail before playback stops.
const MAX_FAILURES: u32 = 5;

/// A command's data, if it has any, or its error.
pub(crate) type Answer = Result<Option<Value>, ErrorBody>;

pub(crate) struct Added {
    pub tracks: u32,
    /// How many were to be added.
    pub of: u32,
}

pub(crate) enum Msg {
    Ask(Ask, oneshot::Sender<Answer>),
    /// `Ask::Play` or `Ask::Add`.
    Add(Ask, oneshot::Sender<Result<Added, ErrorBody>>),
    Loaded(u64, Result<Box<Loaded>, LoadError>),
    SignedOut,
    Probe(oneshot::Sender<Settled>),
    Quit,
}

pub(crate) enum Ask {
    Status,
    Resume,
    // with the command's turn (see `Dispatcher::turns`)
    Pause(u64),
    Toggle(u64),
    Next,
    Previous,
    Seek(SeekTo),
    Volume(VolTo),
    Stop(u64),
    Clear(u64),
    Queue,
    Remove(QueueRemoveArgs),
    Move(QueueMoveArgs),
    Jump(QueueJumpArgs),
    Play {
        turn: u64,
        session: Arc<Session>,
        found: Found,
    },
    Add {
        turn: u64,
        session: Arc<Session>,
        found: Found,
        next: bool,
    },
    Outputs,
    /// The key that was set, and the settings before that.
    ConfigChanged(String, Box<Config>),
}

#[derive(Clone)]
pub(crate) struct PlayerTx(Sender<Msg>);

impl PlayerTx {
    pub fn channel() -> (Self, Receiver<Msg>) {
        let (tx, rx) = channel();
        (Self(tx), rx)
    }

    /// Lost once the player has stopped.
    pub fn send(&self, msg: Msg) {
        let _ = self.0.send(msg);
    }
}

/// Whether the player waits for more audio to be rendered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Settled {
    /// Tracks load, or too little is decoded.
    No,
    /// The current deck waits to start or to seek, and is silent. After a seek it can
    /// need some rendering first, to take the old audio out of a full buffer.
    Silent,
    /// Enough is decoded, and the next track is ready when its time is near.
    Yes,
}

/// Lets a test that renders the audio itself keep step with the player.
#[derive(Clone, Default)]
pub struct Probe(Arc<OnceLock<PlayerTx>>);

impl Probe {
    pub(crate) fn attach(&self, player: &PlayerTx) {
        let _ = self.0.set(player.clone());
    }

    /// Runs the player once.
    pub async fn settled(&self) -> Settled {
        let Some(player) = self.0.get() else {
            return Settled::No;
        };
        let (tx, rx) = oneshot::channel();
        player.send(Msg::Probe(tx));
        rx.await.unwrap_or(Settled::No)
    }
}

/// What the player works with.
pub(crate) struct Parts {
    pub config: SharedConfig,
    pub hub: Arc<Hub>,
    pub accounts: Arc<Accounts>,
    pub reporter: Reporter,
    pub audio: Box<dyn Audio>,
    pub clock: Clock,
    pub tuning: Tuning,
    pub rt: Handle,
    pub player: PlayerTx,
}

pub(crate) struct Player {
    parts: Parts,
    /// Whose queue this is.
    session: Option<Arc<Session>>,
    queue: Queue,
    /// A UUID per queue played, for the play events.
    queue_id: String,
    state: PlayState,
    volume: u8,
    /// The queue's place: what plays, or would play on resume.
    cur: Option<Voice>,
    /// The track after it, once it is being loaded.
    next: Option<Voice>,
    /// How the next track's start is stamped in the engine, if it is.
    stamped: Option<Join>,
    /// A next track whose load failed for now: tried again when it is due.
    held: Option<u64>,
    live: Option<Live>,
    /// Since when nothing plays, on the clock.
    idle_since: Duration,
    /// The configured output that was not found.
    missing_output: Option<String>,
    loads: u64,
    failures: u32,
    /// Plays with an older turn come too late: something was played, stopped
    /// or cleared since.
    turn: u64,
    /// The same for adds: something was played or cleared.
    emptied: u64,
    /// Tracks with an older turn do not start: someone paused or stopped.
    quiet: u64,
}

impl Player {
    pub fn new(parts: Parts) -> Self {
        Self {
            parts,
            session: None,
            queue: Queue::default(),
            queue_id: String::new(),
            state: PlayState::Stopped,
            volume: 100,
            cur: None,
            next: None,
            stamped: None,
            held: None,
            live: None,
            idle_since: Duration::ZERO,
            missing_output: None,
            loads: 0,
            failures: 0,
            turn: 0,
            emptied: 0,
            quiet: 0,
        }
    }

    /// The receiver fails when the thread ends, however it does.
    pub fn start(
        self,
        messages: Receiver<Msg>,
    ) -> Result<(JoinHandle<()>, oneshot::Receiver<()>), DaemonError> {
        let (alive, died) = oneshot::channel::<()>();
        let thread = thread::Builder::new()
            .name("tagave-player".into())
            .spawn(move || {
                let _alive = alive;
                self.run(messages);
            })
            .map_err(|err| DaemonError::Thread(err.to_string()))?;
        Ok((thread, died))
    }

    fn run(mut self, messages: Receiver<Msg>) {
        loop {
            let msg = match &self.live {
                None => messages.recv().map_err(|_| RecvTimeoutError::Disconnected),
                Some(_) if self.state == PlayState::Playing => messages.recv_timeout(TICK),
                Some(_) => messages.recv_timeout(PAUSED_TICK),
            };
            // first what has happened, so a command acts on the present
            self.tick();
            match msg {
                Ok(Msg::Ask(ask, reply)) => {
                    let _ = reply.send(self.ask(ask));
                }
                Ok(Msg::Add(ask, reply)) => {
                    let _ = reply.send(self.add(ask));
                }
                Ok(Msg::Loaded(id, result)) => self.loaded(id, result),
                Ok(Msg::SignedOut) => self.signed_out(),
                Ok(Msg::Probe(reply)) => {
                    let _ = reply.send(self.settled());
                }
                Ok(Msg::Quit) | Err(RecvTimeoutError::Disconnected) => {
                    if self.cur.as_ref().is_some_and(|cur| cur.reported) {
                        self.report(PlayEventKind::Skipped);
                    }
                    self.close_output();
                    return;
                }
                Err(RecvTimeoutError::Timeout) => continue,
            }
            self.tick();
        }
    }

    fn tick(&mut self) {
        self.follow_engine();
        self.place_loaded();
        self.start_when_ready();
        self.prepare_next();
        self.stamp_handover();
        self.release_when_idle();
    }

    fn status(&self) -> Status {
        let entry = self.cur.as_ref().and_then(|cur| self.queue.get(cur.uid));
        Status {
            state: self.state,
            position_ms: self.cur.as_ref().map_or(0, Voice::position_ms),
            volume: self.volume,
            track: entry.map(|entry| view(&entry.track)),
            index: self.index(),
            device: self.parts.config.device(),
            here: true,
        }
    }

    /// The queue index of the current entry, -1 for none.
    fn index(&self) -> i32 {
        let at = self
            .cur
            .as_ref()
            .and_then(|cur| self.queue.position(cur.uid));
        at.map_or(-1, |at| at as i32)
    }

    /// Tells the subscribers what plays, and how.
    fn changed(&self) {
        self.parts.hub.emit(&EventBody::State(self.status()));
    }

    fn track_changed(&self, reason: TrackReason) {
        let Status { track, index, .. } = self.status();
        self.parts.hub.emit(&EventBody::Track(TrackEvent {
            track,
            index,
            reason,
        }));
        self.changed();
    }

    fn queue_changed(&self) {
        self.parts.hub.emit(&EventBody::Queue(QueueEvent {
            revision: self.queue.revision(),
        }));
    }

    fn set_state(&mut self, state: PlayState) {
        if self.state != state {
            self.state = state;
            if state == PlayState::Playing {
                self.quiet = 0;
            }
            self.idle_since = self.parts.clock.now();
        }
    }

    /// A play event about the current track.
    fn report(&self, kind: PlayEventKind) {
        if let (Some(session), Some(cur)) = (&self.session, &self.cur)
            && let Some(entry) = self.queue.get(cur.uid)
        {
            let event = PlayEvent {
                kind,
                local_track_id: entry.track.track.local_track_id.clone(),
                queue_id: self.queue_id.clone(),
                played_ms: (cur.heard_ms as u64).min(MAX_MS),
                position_ms: cur.position_ms().min(MAX_MS),
                at: None,
            };
            self.parts.reporter.send(session, event);
        }
    }

    fn new_queue_id(&mut self) {
        self.queue_id = random::uuid();
    }
}
