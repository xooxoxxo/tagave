//! tagave background player.
//!
//! [`run`] takes the socket, serves clients (`socket`, `dispatch`) and plays
//! the queue. Playback belongs to one thread (`player`), which owns the audio
//! engine and never waits for the network: tracks are found in the client's
//! task (`lookup`, `items`), opened on threads of their own (`loader`, `fetch`,
//! `cache`) and handed over as messages. Events go out through `hub`.
//!
//! The daemon is one of the person's devices (`device`), shares their queue
//! with the others (`sync`) and steers them (`remote`).

mod cache;
mod cancel;
mod clock;
mod config;
mod covers;
mod device;
mod dispatch;
mod errors;
mod fetch;
mod fold;
mod hub;
mod items;
mod loader;
mod lookup;
mod loudness;
mod names;
mod output;
mod paths;
mod player;
mod queue;
mod random;
mod remote;
mod report;
mod resolve;
mod session;
mod socket;
mod sync;
mod volume;

use std::fmt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize};
use std::sync::{Arc, RwLock, RwLockReadGuard};

use tagave_proto::DeviceRef;
use tokio::runtime::Handle;
use tokio::sync::Notify;

pub use clock::Clock;
pub use config::{ByteSize, Config, ConfigError, Keys, Layout, Normalize, Theme};
pub use errors::{body as api_error, creds as creds_error};
pub use fetch::Tuning;
pub use fold::fold;
#[cfg(debug_assertions)]
pub use output::SilentAudio;
pub use output::{Audio, OpenOutput, SystemAudio};
pub use paths::{Paths, host, paths, socket_too_long};
pub use player::{Probe, Settled};
pub use resolve::{Candidate, Decision, decide};
pub use session::LoadCreds;
pub use socket::MAX_LINE;

use cache::Cache;
use covers::Covers;
use device::Devices;
use dispatch::Dispatcher;
use hub::Hub;
use player::{Msg, Player, PlayerTx, Wakes};
use report::Reporter;
use session::Accounts;
use socket::Socket;

type Result<T, E = DaemonError> = std::result::Result<T, E>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DaemonError {
    /// Another daemon has the socket.
    AlreadyRunning,
    /// The socket could not be made, or its folder is not safe.
    Socket(String),
    Config(ConfigError),
    Thread(String),
    /// The player's thread ended by itself.
    PlayerDied,
}

impl DaemonError {
    /// What `tagave daemon` exits with.
    pub fn exit_code(&self) -> i32 {
        match self {
            Self::AlreadyRunning => 3,
            _ => 1,
        }
    }
}

impl fmt::Display for DaemonError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::AlreadyRunning => f.write_str("The player is already running"),
            Self::Socket(detail) => f.write_str(detail),
            Self::Config(err) => err.fmt(f),
            Self::PlayerDied => f.write_str("The player failed"),
            Self::Thread(detail) => write!(f, "could not start a thread: {detail}"),
        }
    }
}

impl std::error::Error for DaemonError {}

/// What [`run`] works with. [`DaemonOpts::system`] is the real machine.
pub struct DaemonOpts {
    pub paths: Paths,
    pub audio: Box<dyn Audio>,
    pub creds: LoadCreds,
    pub clock: Clock,
    pub tuning: Tuning,
    /// Stop on SIGINT and SIGTERM.
    pub signals: bool,
    /// Lets a test wait for the player.
    pub probe: Probe,
}

impl DaemonOpts {
    pub fn system() -> Self {
        Self {
            paths: paths(),
            audio: Box::new(SystemAudio),
            creds: Arc::new(tagave_api::load_creds),
            clock: Clock::default(),
            tuning: Tuning::default(),
            signals: true,
            probe: Probe::default(),
        }
    }
}

/// Runs the player until `quit` or a signal.
pub async fn run(opts: DaemonOpts) -> Result<()> {
    let socket = Socket::bind(&opts.paths.socket)?;
    let _alive = socket::alive(&opts.paths.socket);
    let config = SharedConfig::load(opts.paths.config).map_err(DaemonError::Config)?;
    let rt = Handle::current();
    let hub = Arc::new(Hub::default());
    let (player, messages) = PlayerTx::channel();
    opts.probe.attach(&player);
    let ended = player.clone();
    let accounts = Arc::new(Accounts::new(
        config.clone(),
        opts.creds,
        Cache::new(&opts.paths.cache),
        hub.clone(),
        Box::new(move || ended.send(Msg::SignedOut)),
    ));
    let (reporter, reports) = Reporter::start(&rt, accounts.clone(), opts.tuning);
    let wakes = Arc::new(Wakes::default());
    let (volume, mut keeper) = volume::Keeper::new(opts.paths.volume);
    let (thread, died) = Player::new(player::Parts {
        config: config.clone(),
        hub: hub.clone(),
        accounts: accounts.clone(),
        reporter,
        audio: opts.audio,
        clock: opts.clock,
        tuning: opts.tuning,
        rt,
        player: player.clone(),
        wakes: wakes.clone(),
        volume,
    })
    .start(messages)?;
    let (devices, jobs) = Devices::new(
        config.clone(),
        accounts.clone(),
        hub.clone(),
        player.clone(),
        wakes,
        opts.tuning,
    );
    let devices = Arc::new(devices);

    let quit = Arc::new(Notify::new());
    let dispatcher = Arc::new(Dispatcher {
        config: config.clone(),
        accounts: accounts.clone(),
        hub,
        player: player.clone(),
        devices: devices.clone(),
        covers: Covers::new(&opts.paths.cache),
        quit: quit.clone(),
        stopping: AtomicBool::new(false),
        turns: AtomicU64::new(0),
        coming: AtomicUsize::new(0),
    });
    let stop = async {
        tokio::select! {
            () = quit.notified() => {
                // lets the reply to `quit` out
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            () = signal(), if opts.signals => {}
        }
    };
    let ended = tokio::select! {
        () = socket::serve(&socket.listener, dispatcher) => Ok(()),
        () = stop => Ok(()),
        () = Box::pin(devices.run(jobs)) => Ok(()),
        never = keeper.run() => match never {},
        // its sender is dropped with the thread
        _ = died => Err(DaemonError::PlayerDied),
    };
    let place = player.get(Msg::Quit).await.flatten();
    let _ = tokio::task::spawn_blocking(move || thread.join()).await;
    keeper.save();
    let deadline = tokio::time::Instant::now() + opts.tuning.flush;
    // The place, and this device goes, before a new daemon can start: one
    // with the same device id would be taken off the list by this leave.
    let goodbye = async {
        if let Some(session) = accounts.current() {
            if let Some(place) = place {
                let _ = session.api.put_queue(&place).await;
            }
            let _ = session.api.leave(&config.device().id).await;
        }
    };
    let _ = tokio::time::timeout_at(deadline, goodbye).await;
    // A new daemon can start from here on. The socket file goes while the lock
    // is still held, so it is never the new daemon's.
    drop(socket);
    // the last play events
    let _ = tokio::time::timeout_at(deadline, reports).await;
    ended
}

async fn signal() {
    use tokio::signal::unix::{SignalKind, signal};
    let (Ok(mut int), Ok(mut term)) = (
        signal(SignalKind::interrupt()),
        signal(SignalKind::terminate()),
    ) else {
        // the signals keep their default: they end the process
        return std::future::pending().await;
    };
    tokio::select! {
        _ = int.recv() => {}
        _ = term.recv() => {}
    }
}

/// The settings in force, and their file.
#[derive(Clone)]
pub(crate) struct SharedConfig {
    path: Arc<PathBuf>,
    config: Arc<RwLock<Config>>,
}

impl SharedConfig {
    fn load(path: PathBuf) -> Result<Self, ConfigError> {
        let config = Config::load(&path)?;
        Ok(Self {
            path: Arc::new(path),
            config: Arc::new(RwLock::new(config)),
        })
    }

    fn read(&self) -> RwLockReadGuard<'_, Config> {
        self.config.read().unwrap_or_else(|p| p.into_inner())
    }

    /// Starts from the file, which the person may have edited since.
    /// Returns the settings as they were.
    fn set(&self, key: &str, value: &str) -> Result<Config, ConfigError> {
        let mut config = self.config.write().unwrap_or_else(|p| p.into_inner());
        let mut new = Config::load(&self.path)?;
        new.set(key, value)?;
        new.save(&self.path)?;
        Ok(std::mem::replace(&mut config, new))
    }

    fn device(&self) -> DeviceRef {
        let config = self.read();
        DeviceRef {
            id: config.device_id.clone(),
            name: config.name.clone(),
        }
    }
}
