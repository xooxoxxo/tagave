//! The player: one thread that owns the audio engine, the queue's place and
//! the play state.
//!
//! It takes messages ([`Msg`]) and, while the output is open, looks at the
//! engine every [`TICK`]. With the output closed it sleeps until a message
//! comes.
//!
//! - `commands`: what clients ask for.
//! - `edits`: changes to the queue's entries.
//! - `claim`: a play here, until the server has it.
//! - `shared`: the queue that the person's devices share.
//! - `handoff`: commands from them, and the queue moving between them.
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
//! **This device is one of several.** The queue is the person's, and one device
//! at a time plays it (`shared`). While another does, the queue here is a copy
//! that rests at that device's place.

mod claim;
mod commands;
mod decks;
mod edits;
mod follow;
mod handoff;
mod handover;
mod load;
mod shared;

use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Arc, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde_json::Value;
use tagave_api::{CommandAction, DeviceState, PlayEvent, PlayEventKind, QueueContext, QueueWrite};
use tagave_proto::{
    ErrorBody, EventBody, PlayState, QueueEvent, QueueJumpArgs, SeekTo, Status, TrackEvent,
    TrackReason, VolTo,
};
use tokio::runtime::Handle;
use tokio::sync::{Notify, oneshot, watch};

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
pub(crate) use commands::why_not;
use decks::{Live, Opening, Voice};
pub(crate) use edits::{Edit, Plan};
use handover::Join;
use shared::Shared;
pub(crate) use shared::{News, NotDone, Place, Wants};

/// How often the engine's events are read while something plays.
const TICK: Duration = Duration::from_millis(20);
/// The same while paused with the output still open.
const PAUSED_TICK: Duration = Duration::from_millis(250);
/// A sleep that is noticed.
const SLEPT: Duration = Duration::from_secs(3);
/// A track that is silent for this long waits for the server.
const DRY: Duration = Duration::from_secs(1);
/// Tracks in a row that may fail before playback stops.
const MAX_FAILURES: u32 = 5;

/// A command's data, if it has any, or its error.
pub(crate) type Answer = Result<Option<Value>, ErrorBody>;

#[derive(Clone, Copy)]
pub(crate) struct Added {
    pub tracks: u32,
    /// How many were to be added.
    pub of: u32,
}

pub(crate) enum Msg {
    Ask(Ask, oneshot::Sender<Answer>),
    /// Play these tracks here.
    Play {
        turn: u64,
        session: Arc<Session>,
        found: Found,
        context: Option<QueueContext>,
        reply: oneshot::Sender<Result<Added, ErrorBody>>,
    },
    Plan(Edit, oneshot::Sender<Result<Plan, ErrorBody>>),
    News(Arc<Session>, News),
    Wants(oneshot::Sender<Wants>),
    /// What to write, and the number its answer comes back with.
    ClaimWrite(oneshot::Sender<Option<(u64, QueueWrite)>>),
    SaveWrite(oneshot::Sender<Option<(u64, QueueWrite)>>),
    Device(oneshot::Sender<DeviceState>),
    Place(oneshot::Sender<Place>),
    Loaded(u64, Result<Box<Loaded>, LoadError>),
    SignedOut,
    /// Where on the server a track's cover is, if it has one.
    CoverUrl(String, oneshot::Sender<Result<Option<String>, ErrorBody>>),
    Probe(oneshot::Sender<Settled>),
    /// Answers with the place to save.
    Quit(oneshot::Sender<Option<QueueWrite>>),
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
    Queue,
    Jump(QueueJumpArgs),
    /// Whether another device may be sent there.
    CheckJump(QueueJumpArgs),
    /// Bring the music to this machine.
    Here,
    /// A play on another device, with its turn: refused when it comes late.
    Elsewhere(u64),
    /// Keep music that is on its way to this device from starting.
    HoldBack,
    /// The music went to this device: go quiet, unless someone pressed play
    /// here since. With [`Place::presses`] and [`Place::owner`].
    MovedTo(String, u64, Option<String>),
    /// Another device got this command.
    Sent(String, CommandAction),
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

    /// `None` once the player has stopped.
    pub async fn get<T>(&self, msg: impl FnOnce(oneshot::Sender<T>) -> Msg) -> Option<T> {
        let (tx, rx) = oneshot::channel();
        self.send(msg(tx));
        rx.await.ok()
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

/// Wakes the tasks that tell the server about this device.
#[derive(Default)]
pub(crate) struct Wakes {
    /// Its state changed.
    pub beat: Notify,
    /// [`Wants`] may have changed.
    pub sync: Notify,
    /// The machine slept.
    pub slept: Notify,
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
    pub wakes: Arc<Wakes>,
    /// The volume to start with; changes are kept (see `volume`).
    pub volume: watch::Sender<u8>,
}

pub(crate) struct Player {
    parts: Parts,
    shared: Shared,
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
    /// An output on its way. `live` is `None` meanwhile.
    opening: Option<Opening>,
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
    /// [`Clock::asleep`] at the last look.
    asleep: Duration,
    /// Since when the track that plays has no data, on the clock.
    dry_since: Option<Duration>,
    /// That was told.
    waiting: bool,
}

impl Player {
    pub fn new(parts: Parts) -> Self {
        let volume = *parts.volume.borrow();
        Self {
            asleep: parts.clock.asleep(),
            volume,
            parts,
            shared: Shared::default(),
            session: None,
            queue: Queue::default(),
            queue_id: String::new(),
            state: PlayState::Stopped,
            cur: None,
            next: None,
            stamped: None,
            held: None,
            live: None,
            opening: None,
            idle_since: Duration::ZERO,
            missing_output: None,
            loads: 0,
            failures: 0,
            turn: 0,
            emptied: 0,
            quiet: 0,
            dry_since: None,
            waiting: false,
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
                None if self.opening.is_some() => messages.recv_timeout(TICK),
                None => messages.recv().map_err(|_| RecvTimeoutError::Disconnected),
                Some(_) if self.state == PlayState::Playing => messages.recv_timeout(TICK),
                Some(_) => messages.recv_timeout(PAUSED_TICK),
            };
            // first what has happened, so a command acts on the present
            self.tick();
            match msg {
                Ok(Msg::Ask(ask, reply)) => {
                    let _ = reply.send(self.ask_here(ask));
                }
                Ok(Msg::Play {
                    turn,
                    session,
                    found,
                    context,
                    reply,
                }) => {
                    let _ = reply.send(self.play_new(turn, session, found, context));
                }
                Ok(Msg::Plan(edit, reply)) => {
                    let _ = reply.send(self.plan(edit));
                }
                Ok(Msg::News(session, news)) => self.news(session, news),
                Ok(Msg::Wants(reply)) => {
                    let _ = reply.send(self.wants());
                }
                Ok(Msg::ClaimWrite(reply)) => {
                    let _ = reply.send(self.claim_write());
                }
                Ok(Msg::SaveWrite(reply)) => {
                    let _ = reply.send(self.save_write());
                }
                Ok(Msg::Device(reply)) => {
                    let _ = reply.send(self.device_state());
                }
                Ok(Msg::Place(reply)) => {
                    let _ = reply.send(self.whereabouts());
                }
                Ok(Msg::Loaded(id, result)) => self.loaded(id, result),
                Ok(Msg::SignedOut) => self.signed_out(),
                Ok(Msg::CoverUrl(track, reply)) => {
                    let _ = reply.send(self.cover_url(&track));
                }
                Ok(Msg::Probe(reply)) => {
                    let _ = reply.send(self.settled());
                }
                Ok(Msg::Quit(reply)) => {
                    self.quit();
                    let _ = reply.send(self.save_write().map(|(_, write)| write));
                    return;
                }
                Err(RecvTimeoutError::Disconnected) => return self.quit(),
                Err(RecvTimeoutError::Timeout) => continue,
            }
            self.tick();
        }
    }

    fn quit(&mut self) {
        if self.cur.as_ref().is_some_and(|cur| cur.reported) {
            self.report(PlayEventKind::Skipped);
        }
        self.close_output();
    }

    /// After a sleep another device may have the queue, and the event stream
    /// can look open when it is dead. Heartbeats bring this here too, so it
    /// is noticed soon whatever this device does.
    fn notice_sleep(&mut self) {
        let asleep = self.parts.clock.asleep();
        let before = std::mem::replace(&mut self.asleep, asleep);
        if asleep.saturating_sub(before) > SLEPT && self.session.is_some() {
            self.shared.read_after(shared::ANY);
            self.parts.wakes.sync.notify_one();
            self.parts.wakes.slept.notify_one();
        }
    }

    fn tick(&mut self) {
        self.notice_sleep();
        self.follow_opening();
        self.follow_engine();
        self.place_loaded();
        self.start_when_ready();
        self.prepare_next();
        self.stamp_handover();
        self.release_when_idle();
        self.save_now_and_then();
        self.notice_wait();
    }

    /// Tells when the track that plays has been silent for want of data, and
    /// when that is over.
    fn notice_wait(&mut self) {
        let now = self.parts.clock.now();
        let playing = self.state == PlayState::Playing;
        let dry = playing && self.live.is_some() && self.cur.as_ref().is_some_and(Voice::is_dry);
        self.dry_since = dry.then(|| self.dry_since.unwrap_or(now));
        let waiting = self
            .dry_since
            .is_some_and(|since| now.saturating_sub(since) > DRY);
        if std::mem::replace(&mut self.waiting, waiting) != waiting && playing {
            self.tell_state();
        }
    }

    fn status(&self) -> Status {
        if let Some(status) = self.remote_status() {
            return status;
        }
        let entry = self.cur.as_ref().and_then(|cur| self.queue.get(cur.uid));
        Status {
            state: self.state,
            position_ms: self.cur.as_ref().map_or(0, Voice::position_ms),
            volume: self.volume,
            track: entry.map(|entry| view(&entry.track)),
            index: self.index(),
            device: self.parts.config.device(),
            here: true,
            waiting: (self.waiting && self.state == PlayState::Playing)
                .then(|| "Waiting for the server".into()),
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

    /// This device's state changed.
    fn changed(&self) {
        self.parts.wakes.beat.notify_one();
        self.tell_state();
    }

    /// Tells the subscribers what plays, and how.
    fn tell_state(&self) {
        self.parts.hub.emit(&EventBody::State(self.status()));
    }

    fn track_changed(&mut self, reason: TrackReason) {
        self.moved();
        self.parts.wakes.beat.notify_one();
        self.tell_track(reason);
    }

    fn tell_track(&self, reason: TrackReason) {
        let Status { track, index, .. } = self.status();
        self.parts.hub.emit(&EventBody::Track(TrackEvent {
            track,
            index,
            reason,
        }));
        self.tell_state();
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
