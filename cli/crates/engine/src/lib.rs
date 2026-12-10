//! tagave audio engine: decode, resample, stretch, output.
//!
//! The engine core (task C2): two sample-stamped decks, a command queue, the
//! mixer, ramps and an offline output for tests. Decoding, resampling, the
//! stretch stage and the device output (task C3): [`open_source`] turns a
//! file or stream into a [`DeckSource`] fed by its own decode thread, and
//! [`CpalOutput`] plays the engine on a sound device. The daemon that drives
//! the engine comes in C6.
//!
//! # Shape
//!
//! - [`Engine`] is the control side. It lives on normal threads, prepares
//!   sources and sends commands over a lock-free `rtrb` ring, each stamped
//!   with an [`At`].
//! - The render callback (`mixer::Renderer`) owns both decks. It applies a
//!   stamped command on its exact frame by splitting the block there. The
//!   per-deck chain is: stretch (a deck that has only played at 1.0 skips
//!   it; see [`deck`]) → level → fade gain → transport ramp; then the decks
//!   are summed and the master volume (ramped over 10 ms) is applied.
//! - [`EventRx`] carries [`EngineEvent`]s back.
//! - Sources are fed through [`DeckSource`] / [`SourceFeeder`]; see
//!   [`deck`] for the seek-generation scheme and [`decode`] for the decoder
//!   thread that drives it.
//!
//! # Units
//!
//! Engine time, deck positions and `Seek { frame }` are frames at the output
//! rate. [`SourceInfo`] describes the file at its own rate;
//! [`SourceInfo::output_frames`] converts its length.
//!
//! # Ramps
//!
//! `Pause`, `Seek` and `Stop` ramp out linearly over 10 ms of the output rate
//! (480 frames at 48 kHz) before they act; `Start { ramp: true }` ramps in
//! over 10 ms. After a seek or an underrun the deck ramps in when data
//! arrives again. `Level` is applied on its frame without a ramp.
//!
//! # Real-time rules
//!
//! The callback never allocates, frees, locks or makes a syscall:
//! - every buffer is sized when the engine is built or a source is loaded;
//! - commands wait in a fixed table of 256 pending slots (see `mixer`); a
//!   full queue makes `send`, `load` and `volume` return
//!   `EngineError::CommandQueueFull` with no effect;
//! - a replaced or stopped source goes to a drop queue that a background
//!   thread empties; if that queue is full the load waits a block;
//! - events go out on a fixed ring and are dropped, not waited for, when the
//!   reader falls 1024 behind; position events leave 64 slots free for the
//!   others (see [`EventRx`]).
//!
//! The test binary checks the first point with a counting global allocator.
//! The stretcher is C++ (signalsmith-stretch); its `process` works in buffers
//! sized at construction, but its heap use is not visible to that check.

mod command;
mod cpal_output;
pub mod deck;
pub mod decode;
mod events;
mod gapless;
mod mixer;
mod output;
mod ramp;
mod resample;
mod stretch;
mod time;

use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, mpsc};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use rtrb::{Consumer, Producer, RingBuffer};

pub use command::{Curve, DeckCmd, DeckId};
pub use cpal_output::{CpalOutput, Opened, OpenedDevice, list_outputs};
pub use deck::{DeckSource, SeekControl, SourceFeeder};
pub use decode::{DecodeError, SourceInfo, open_source, supported};
pub use events::{EngineEvent, EventRx};
pub use output::{ErrorTx, OfflineOutput, Output, OutputError, RenderFn};
pub use stretch::Stretch;
/// What [`open_source`] reads from.
pub use symphonia::core::io::MediaSource;
pub use time::{At, SampleTime};

use command::{Msg, Op, Target};
use deck::{Ctx, LoadedSource};
use mixer::{Renderer, Shared};
use output::ErrorFlags;

const COMMANDS: usize = 1024;
const EVENTS: usize = 1024;
const DROPS: usize = 16;

/// Why the engine could not start or reopen its output.
#[derive(Debug)]
pub enum EngineError {
    Output(OutputError),
    /// The output did not hand the render closure back on `close`.
    OutputBusy,
    /// The drop-queue thread could not start.
    Thread(String),
    /// The command queue is full (the output is closed or stalled); the
    /// command was not sent and had no effect.
    CommandQueueFull,
    /// No output is open (the last open or reopen failed), so a source
    /// cannot be prepared for a rate. Reopen the output, then load.
    NoOutput,
}

impl fmt::Display for EngineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            EngineError::Output(e) => e.fmt(f),
            EngineError::OutputBusy => write!(f, "the audio output still holds the renderer"),
            EngineError::Thread(e) => write!(f, "could not start the engine thread: {e}"),
            EngineError::CommandQueueFull => write!(f, "the engine command queue is full"),
            EngineError::NoOutput => write!(f, "no audio output is open"),
        }
    }
}

impl std::error::Error for EngineError {}

impl From<OutputError> for EngineError {
    fn from(e: OutputError) -> Self {
        EngineError::Output(e)
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// Holds the renderer inside the output's render closure. When the output
/// drops the closure (on `close`, on a normal thread), the renderer goes back
/// to the engine so `reopen_output` keeps every deck.
struct Holder {
    renderer: Option<Box<Renderer>>,
    slot: Arc<Mutex<Option<Box<Renderer>>>>,
}

impl Holder {
    fn render(&mut self, buf: &mut [f32]) {
        match self.renderer.as_mut() {
            Some(r) => r.render(buf),
            None => buf.fill(0.0),
        }
    }
}

impl Drop for Holder {
    fn drop(&mut self) {
        if let Some(r) = self.renderer.take() {
            *lock(&self.slot) = Some(r);
        }
    }
}

/// Empties the drop queue off the audio thread.
struct Janitor {
    stop: Arc<AtomicBool>,
    handle: JoinHandle<()>,
}

impl Janitor {
    fn spawn(mut drops: Consumer<LoadedSource>) -> Result<Self, EngineError> {
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let handle = thread::Builder::new()
            .name("tagave-engine-drop".into())
            .spawn(move || {
                loop {
                    while drops.pop().is_ok() {}
                    if flag.load(Ordering::Acquire) {
                        break;
                    }
                    thread::park_timeout(Duration::from_millis(20));
                }
            })
            .map_err(|e| EngineError::Thread(e.to_string()))?;
        Ok(Self { stop, handle })
    }
}

/// What `Engine::reopen_output` found.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Reopened {
    /// The output rate now.
    pub rate: u32,
    /// The rate differs from before: both decks were unloaded (their sources
    /// and stretchers were built for the old rate); load them again.
    pub changed: bool,
}

/// The control side's view of one deck's source.
#[derive(Default)]
struct DeckControl {
    seek: Option<SeekControl>,
    /// Counts loads (and rate resets); a seek carries the epoch it was issued
    /// under and is dropped if the deck has moved on.
    epoch: u64,
}

/// The control side of the engine.
pub struct Engine {
    output: Mutex<Box<dyn Output>>,
    commands: Mutex<Producer<Msg>>,
    controls: Mutex<[DeckControl; 2]>,
    shared: Arc<Shared>,
    slot: Arc<Mutex<Option<Box<Renderer>>>>,
    flags: Arc<ErrorFlags>,
    side: mpsc::Sender<EngineEvent>,
    dropped: AtomicU64,
    /// The rate of the last successful open. A failed open never clears it,
    /// so the next reopen compares against the rate the decks were built for.
    last_rate: AtomicU32,
    janitor: Option<Janitor>,
}

impl Engine {
    /// Builds the engine and opens `output`.
    pub fn new(output: Box<dyn Output>) -> Result<(Engine, EventRx), EngineError> {
        let (cmd_tx, cmd_rx) = RingBuffer::new(COMMANDS);
        let (ev_tx, ev_rx) = RingBuffer::new(EVENTS);
        let (drop_tx, drop_rx) = RingBuffer::new(DROPS);
        let (side_tx, side_rx) = mpsc::channel();
        let shared = Arc::new(Shared::default());
        let flags = Arc::new(ErrorFlags::default());
        let ctx = Ctx {
            events: ev_tx,
            drop: drop_tx,
            rate: 0,
        };
        let renderer = Box::new(Renderer::new(shared.clone(), flags.clone(), cmd_rx, ctx));
        let engine = Engine {
            output: Mutex::new(output),
            commands: Mutex::new(cmd_tx),
            controls: Mutex::new(Default::default()),
            shared,
            slot: Arc::new(Mutex::new(None)),
            flags,
            side: side_tx,
            dropped: AtomicU64::new(0),
            last_rate: AtomicU32::new(0),
            janitor: Some(Janitor::spawn(drop_rx)?),
        };
        engine.open(renderer)?;
        Ok((
            engine,
            EventRx {
                rt: ev_rx,
                side: side_rx,
            },
        ))
    }

    /// Opens the output with `renderer`; returns the rate. When the last
    /// good rate differs, both decks are unloaded before the first block at
    /// the new rate. On failure the rate reads 0 (no output) and the last
    /// good rate is kept.
    fn open(&self, renderer: Box<Renderer>) -> Result<u32, EngineError> {
        let previous = self.last_rate.load(Ordering::Acquire);
        let mut output = lock(&self.output);
        // Silence until the rate is known.
        self.shared.rate.store(0, Ordering::Release);
        self.shared
            .channels
            .store(u32::from(output.channels()), Ordering::Release);
        let mut holder = Holder {
            renderer: Some(renderer),
            slot: self.slot.clone(),
        };
        let render: RenderFn = Box::new(move |buf: &mut [f32]| holder.render(buf));
        let errors = ErrorTx {
            events: self.side.clone(),
            flags: self.flags.clone(),
        };
        let rate = output.open(render, errors)?;
        if previous != 0 && previous != rate {
            for slot in lock(&self.controls).iter_mut() {
                slot.seek = None;
                slot.epoch += 1;
            }
            self.shared.reset.store(true, Ordering::Release);
        }
        self.shared
            .channels
            .store(u32::from(output.channels()), Ordering::Release);
        self.shared.rate.store(rate, Ordering::Release);
        self.last_rate.store(rate, Ordering::Release);
        Ok(rate)
    }

    /// The output sample rate; 0 while no output is open (after a failed
    /// open or reopen).
    pub fn rate(&self) -> u32 {
        self.shared.rate.load(Ordering::Acquire)
    }

    /// The engine time at the end of the last rendered block.
    pub fn now(&self) -> SampleTime {
        self.shared.now.load(Ordering::Acquire)
    }

    /// Loads `src` on `deck`, replacing (and later freeing, off the audio
    /// thread) what was there. The deck comes up paused at the source's start.
    /// On `CommandQueueFull` or `NoOutput` nothing changed and `src` is
    /// dropped.
    pub fn load(&self, deck: DeckId, src: DeckSource) -> Result<(), EngineError> {
        let rate = self.rate();
        if rate == 0 {
            return Err(EngineError::NoOutput);
        }
        let control = src.control();
        let loaded = LoadedSource::new(src, rate);
        self.push_with(At::Now, Target::Deck(deck), || {
            let mut controls = lock(&self.controls);
            let slot = &mut controls[deck.index()];
            slot.epoch += 1;
            slot.seek = Some(control);
            Some(Op::Load {
                src: loaded,
                epoch: slot.epoch,
            })
        })
    }

    /// Sends a command for `deck`, applied on frame `at`. On
    /// `CommandQueueFull` the command had no effect (a seek did not move the
    /// feeder). A seek on an empty deck does nothing.
    pub fn send(&self, deck: DeckId, at: At, cmd: DeckCmd) -> Result<(), EngineError> {
        self.push_with(at, Target::Deck(deck), || {
            Some(match cmd {
                DeckCmd::Start { ramp } => Op::Start { ramp },
                DeckCmd::Pause => Op::Pause,
                DeckCmd::Stop => Op::Stop,
                DeckCmd::Seek { frame } => {
                    let controls = lock(&self.controls);
                    let slot = &controls[deck.index()];
                    // Bumped only now that the queue has room for the seek.
                    Op::Seek {
                        generation: slot.seek.as_ref()?.seek(frame),
                        epoch: slot.epoch,
                    }
                }
                DeckCmd::Level { db } => Op::Level {
                    gain: ramp::db_to_gain(db),
                },
                DeckCmd::Fade { to, frames, curve } => Op::Fade { to, frames, curve },
                DeckCmd::Rate { ratio } => Op::Rate { ratio },
                DeckCmd::Cancel => Op::Cancel,
            })
        })
    }

    /// Sets the master volume (linear), ramped over 10 ms from frame `at`.
    pub fn volume(&self, at: At, linear: f32) -> Result<(), EngineError> {
        let linear = if linear.is_finite() {
            linear.max(0.0)
        } else {
            0.0
        };
        self.push_with(at, Target::Master, || Some(Op::Volume { linear }))
    }

    /// Builds the command only once the queue has room for it, so side
    /// effects of building (a seek moving the feeder) never happen for a
    /// command that is then lost. `op` returning `None` sends nothing.
    fn push_with(
        &self,
        at: At,
        target: Target,
        op: impl FnOnce() -> Option<Op>,
    ) -> Result<(), EngineError> {
        let mut commands = lock(&self.commands);
        if commands.is_full() {
            self.dropped.fetch_add(1, Ordering::Relaxed);
            return Err(EngineError::CommandQueueFull);
        }
        let Some(op) = op() else { return Ok(()) };
        let lost = self.flags.lost_count.load(Ordering::Acquire);
        // Cannot fail: this thread holds the only producer and saw a free slot.
        let _ = commands.push(Msg {
            at,
            target,
            op,
            lost,
        });
        Ok(())
    }

    /// Commands refused with `CommandQueueFull` so far.
    pub fn dropped_commands(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }

    /// The last error the output reported, if any.
    pub fn last_output_error(&self) -> Option<OutputError> {
        lock(&self.flags.last).clone()
    }

    /// Stops the output. The decks keep their state. The rate reads 0 until
    /// the next open, so `load` fails with `NoOutput`; the last good rate is
    /// kept for the reopen comparison.
    pub fn close_output(&self) {
        lock(&self.output).close();
        self.shared.rate.store(0, Ordering::Release);
    }

    /// Closes and opens the output again. After an `OutputLost` the decks
    /// come back paused. At the same rate every deck keeps its source; at a
    /// new rate both decks are unloaded (`changed: true`): load them again.
    /// "Same" compares with the last open that worked, so a failed reopen in
    /// between changes nothing; while no output is open, `load` fails.
    pub fn reopen_output(&mut self) -> Result<Reopened, EngineError> {
        let old = self.last_rate.load(Ordering::Acquire);
        self.close_output();
        let renderer = lock(&self.slot).take().ok_or(EngineError::OutputBusy)?;
        self.flags.lost.store(false, Ordering::Release);
        let rate = self.open(renderer)?;
        Ok(Reopened {
            rate,
            changed: rate != old,
        })
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        self.close_output();
        if let Some(j) = self.janitor.take() {
            j.stop.store(true, Ordering::Release);
            j.handle.thread().unpark();
            let _ = j.handle.join();
        }
    }
}
