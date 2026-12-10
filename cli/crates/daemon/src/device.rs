//! This daemon as one of the person's devices: its heartbeat, and the event
//! stream with the other devices, the queue's changes and their commands.
//!
//! While someone is signed in, three loops run side by side: `beats`, `listen`
//! and `sync` (the queue, in `sync.rs`). The first error that trying again does
//! not fix ends all three; a command or a new sign-in starts them again. While
//! the server is away each waits longer and longer, and the first one that gets
//! through brings back the other two.

use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use tagave_api::{ApiError, DeviceView, PlayerEvent, SseStream};
use tagave_proto::{DeviceView as DeviceRow, DevicesData, ErrorBody, ErrorCode, EventBody};
use tokio::sync::{Notify, mpsc, watch};
use tokio::time::{Instant, sleep, sleep_until, timeout};

use crate::SharedConfig;
use crate::errors::{self, is_away, is_final};
use crate::fetch::Tuning;
use crate::hub::Hub;
use crate::player::{Msg, News, PlayerTx, Wakes};
use crate::session::{Accounts, Session};
use crate::sync::Job;

/// The server takes about four states a second from all devices together.
const BEAT_PAUSE: Duration = Duration::from_millis(250);

/// What is known of the person's devices.
#[derive(Default)]
pub(crate) struct World {
    pub devices: Vec<DeviceView>,
    /// When `devices` came.
    pub heard: Option<Instant>,
    /// The queue was read since the sign-in.
    pub synced: bool,
    /// Why the last heartbeat did not get through.
    pub away: Option<String>,
    /// Why there is no connection, once one was tried.
    pub down: Option<ErrorBody>,
    /// It is not tried again by itself.
    pub stopped: bool,
    /// The server, or a proxy before it, refused: only [`Try::Act`] helps.
    pub refused: bool,
}

/// What a command does about a connection that was given up.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Try {
    /// Leaves it.
    No,
    /// A list, which an open screen asks for again and again. Tries once
    /// more, unless the server refused: that can get an address banned.
    Look,
    /// A person plays or steers: tries once more.
    Act,
}

impl World {
    pub fn data(&self, config: &SharedConfig) -> DevicesData {
        DevicesData {
            devices: self.rows(config),
            away: self.away.clone(),
        }
    }

    /// As `devices.list` numbers them, this one included.
    pub fn rows(&self, config: &SharedConfig) -> Vec<DeviceRow> {
        let me = config.device();
        let row = |device: &DeviceView| {
            let state = &device.state;
            let here = state.device_id == me.id;
            DeviceRow {
                n: 0,
                id: state.device_id.clone(),
                name: if here { &me.name } else { &state.name }.clone(),
                online: device.online || here,
                playing: device.online && state.playing,
                blocked: device.online && state.blocked,
                here,
            }
        };
        let mut rows: Vec<_> = self.devices.iter().map(row).collect();
        if !rows.iter().any(|row| row.here) {
            rows.push(DeviceRow {
                n: 0,
                id: me.id,
                name: me.name,
                online: true,
                playing: false,
                blocked: false,
                here: true,
            });
        }
        for (n, row) in (1..).zip(&mut rows) {
            row.n = n;
        }
        rows
    }
}

pub(crate) struct Devices {
    config: SharedConfig,
    accounts: Arc<Accounts>,
    pub hub: Arc<Hub>,
    pub player: PlayerTx,
    pub wakes: Arc<Wakes>,
    pub tuning: Tuning,
    pub world: watch::Sender<World>,
    jobs: mpsc::UnboundedSender<Job>,
    /// See [`Devices::nudge`].
    again: Notify,
    /// See [`Devices::back`].
    pub ups: watch::Sender<()>,
}

impl Devices {
    /// The receiver is for [`Devices::run`].
    pub fn new(
        config: SharedConfig,
        accounts: Arc<Accounts>,
        hub: Arc<Hub>,
        player: PlayerTx,
        wakes: Arc<Wakes>,
        tuning: Tuning,
    ) -> (Self, mpsc::UnboundedReceiver<Job>) {
        let (jobs, rx) = mpsc::unbounded_channel();
        let devices = Self {
            config,
            accounts,
            hub,
            player,
            wakes,
            tuning,
            world: watch::Sender::default(),
            jobs,
            again: Notify::new(),
            ups: watch::Sender::default(),
        };
        (devices, rx)
    }

    /// A command needs the server: a connection that was given up is tried
    /// once more.
    pub fn nudge(&self, how: Try) {
        let stopped = self.world.send_if_modified(|world| {
            let again = match how {
                Try::No => false,
                Try::Look => world.stopped && !world.refused,
                Try::Act => world.stopped,
            };
            if again {
                (world.stopped, world.refused) = (false, false);
                world.down = None;
            }
            again
        });
        if stopped {
            self.again.notify_one();
        }
    }

    /// The server answers again: whoever waits to try tries now.
    pub fn back(&self) {
        self.ups.send_replace(());
    }

    /// Subscribers are told about it once there are devices.
    fn set_away(&self, away: Option<&ApiError>) {
        let away = away.map(|err| errors::body(err).message);
        let changed = self.world.send_if_modified(|world| {
            let changed = world.away.is_some() != away.is_some();
            world.away = away;
            changed
        });
        let told = {
            let world = self.world.borrow();
            world.heard.map(|_| world.data(&self.config))
        };
        if let Some(data) = told.filter(|_| changed) {
            self.hub.emit(&EventBody::Devices(data));
        }
    }

    pub fn send_job(&self, job: Job) {
        let _ = self.jobs.send(job);
    }

    /// Runs until dropped.
    pub async fn run(&self, mut jobs: mpsc::UnboundedReceiver<Job>) {
        let mut changes = self.accounts.changes();
        loop {
            changes.mark_unchanged();
            let (why, refused) = match self.accounts.session(false).await {
                Err(why) => (why, false),
                Ok(session) => {
                    // this sign-in is no change; one that ended is noticed below
                    changes.mark_unchanged();
                    let ended = async {
                        let mut changes = self.accounts.changes();
                        while self.accounts.is_current(&session) {
                            let _ = changes.changed().await;
                        }
                    };
                    self.world.send_replace(World::default());
                    let err = tokio::select! {
                        () = ended => continue,
                        Err(err) = self.beats(&session) => err,
                        Err(err) = self.listen(&session) => err,
                        Err(err) = self.sync(&session, &mut jobs) => err,
                    };
                    self.player.send(Msg::News(session.clone(), News::GivenUp));
                    let why = self.accounts.failed(&session, &err);
                    if why.code != ErrorCode::NotSignedIn {
                        // everybody was told about that one
                        self.hub.error(why.clone());
                    }
                    (why, true)
                }
            };
            self.world.send_replace(World {
                down: Some(why.clone()),
                stopped: true,
                refused,
                ..World::default()
            });
            loop {
                tokio::select! {
                    _ = changes.changed() => break,
                    () = self.again.notified() => break,
                    Some(job) = jobs.recv() => job.refuse(why.clone()),
                }
            }
        }
    }

    /// Tells the server what this device does, now and then and on a change.
    async fn beats(&self, session: &Session) -> Result<Infallible, ApiError> {
        let mut ups = self.ups.subscribe();
        let mut tries = 0;
        let mut refused = false;
        loop {
            let Some(state) = self.player.get(Msg::Device).await else {
                return std::future::pending().await;
            };
            let sent = Instant::now();
            ups.mark_unchanged();
            let told = timeout(self.tuning.call, session.api.heartbeat(&state)).await;
            match told.unwrap_or_else(|_| Err(ApiError::Net("timed out".into()))) {
                Err(err) if is_final(&err) => return Err(err),
                Err(err) if is_away(&err) => {
                    self.set_away(Some(&err));
                    tokio::select! {
                        () = sleep(self.tuning.away(&mut tries)) => {}
                        _ = ups.changed() => {}
                    }
                    continue;
                }
                Ok(()) => {
                    refused = false;
                    if tries > 0 {
                        tries = 0;
                        self.set_away(None);
                        self.back();
                    }
                }
                // the server does not take this state: the next one may do
                Err(err) => {
                    if !std::mem::replace(&mut refused, true) {
                        self.hub.error(errors::body(&err));
                    }
                }
            }
            tokio::select! {
                () = sleep_until(sent + self.tuning.heartbeat) => {}
                () = self.wakes.beat.notified() => sleep_until(sent + BEAT_PAUSE).await,
            }
        }
    }

    async fn listen(&self, session: &Arc<Session>) -> Result<Infallible, ApiError> {
        let mut ups = self.ups.subscribe();
        let mut events = self.connect(session).await?;
        let mut connected = false;
        loop {
            let event = tokio::select! {
                event = events.next() => event,
                _ = ups.changed() => {
                    events.hurry();
                    continue;
                }
                () = self.wakes.slept.notified() => {
                    events.restart();
                    // the others wait since before the sleep
                    self.back();
                    ups.mark_unchanged();
                    continue;
                }
            };
            let event = match event {
                Ok(event) => event,
                Err(err) if is_final(&err) => return Err(err),
                // the stream tries again; a heartbeat sees if the server is away
                Err(_) => {
                    self.wakes.beat.notify_one();
                    continue;
                }
            };
            // before `world`: whoever waits for that asks the player next
            let news = News::Event(event.clone());
            self.player.send(Msg::News(session.clone(), news));
            match event {
                PlayerEvent::Hello => {
                    // the server may have forgotten this device
                    self.wakes.beat.notify_one();
                    if std::mem::replace(&mut connected, true) {
                        self.back();
                        // it is the one that came back
                        ups.mark_unchanged();
                    }
                }
                PlayerEvent::Devices(event) => {
                    let before = {
                        let world = self.world.borrow();
                        world.heard.map(|_| world.data(&self.config))
                    };
                    self.world.send_modify(|world| {
                        world.devices = event.devices;
                        world.heard = Some(Instant::now());
                    });
                    let data = self.world.borrow().data(&self.config);
                    // the first ones also say that the server is there
                    if before.as_ref() != Some(&data) {
                        self.hub.emit(&EventBody::Devices(data));
                    }
                }
                _ => {}
            }
        }
    }

    /// Only the first connection: the stream makes the later ones itself.
    async fn connect(&self, session: &Session) -> Result<SseStream, ApiError> {
        let mut ups = self.ups.subscribe();
        let mut tries = 0;
        loop {
            ups.mark_unchanged();
            match session.api.events().await {
                Err(err) if !is_final(&err) => {
                    let why = errors::body(&err);
                    self.world.send_modify(|world| world.down = Some(why));
                }
                done => {
                    self.world.send_modify(|world| world.down = None);
                    if tries > 0 && done.is_ok() {
                        self.back();
                    }
                    return done;
                }
            }
            tokio::select! {
                () = sleep(self.tuning.away(&mut tries)) => {}
                _ = ups.changed() => {}
            }
        }
    }
}
