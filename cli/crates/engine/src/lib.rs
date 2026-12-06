//! tagave audio engine: decode, resample, stretch, output.
//!
//! This is the engine core (task C2): two sample-stamped decks, a command
//! queue, the mixer, ramps and an offline output for tests. The device output
//! and decoding come in C3, the daemon that drives the engine in C6.
//!
//! # Shape
//!
//! - [`Engine`] is the control side. It lives on normal threads, prepares
//!   sources and sends commands over a lock-free `rtrb` ring, each stamped
//!   with an [`At`].
//! - The render callback (`mixer::Renderer`) owns both decks. It applies a
//!   stamped command on its exact frame by splitting the block there. The
//!   per-deck chain is: stretch (bypassed at a ratio of exactly 1.0) → level
//!   → fade gain → transport ramp; then the decks are summed and the master
//!   volume (ramped over 10 ms) is applied.
//! - [`EventRx`] carries [`EngineEvent`]s back.
//! - Sources are fed through [`DeckSource`] / [`SourceFeeder`]; see
//!   [`deck`] for the seek-generation scheme.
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
//! - commands wait in a fixed table of pending slots;
//! - a replaced or stopped source goes to a drop queue that a background
//!   thread empties; if that queue is full the load waits a block;
//! - events go out on a fixed ring and are dropped, not waited for, when the
//!   reader falls 1024 behind.
//!
//! The test binary checks the first point with a counting global allocator.
//! The stretcher is C++ (signalsmith-stretch); its `process` works in buffers
//! sized at construction, but its heap use is not visible to that check.

mod command;
pub mod deck;
mod events;
mod mixer;
mod output;
mod ramp;
mod time;

use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, mpsc};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use rtrb::{Consumer, Producer, RingBuffer};

pub use command::{Curve, DeckCmd, DeckId};
pub use deck::{DeckSource, SeekControl, SourceFeeder};
pub use events::{EngineEvent, EventRx};
pub use output::{ErrorTx, OfflineOutput, Output, OutputError, RenderFn};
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
}

impl fmt::Display for EngineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            EngineError::Output(e) => e.fmt(f),
            EngineError::OutputBusy => write!(f, "the audio output still holds the renderer"),
            EngineError::Thread(e) => write!(f, "could not start the engine thread: {e}"),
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

/// The control side of the engine.
pub struct Engine {
    output: Mutex<Box<dyn Output>>,
    commands: Mutex<Producer<Msg>>,
    controls: Mutex<[Option<SeekControl>; 2]>,
    shared: Arc<Shared>,
    slot: Arc<Mutex<Option<Box<Renderer>>>>,
    flags: Arc<ErrorFlags>,
    side: mpsc::Sender<EngineEvent>,
    dropped: AtomicU64,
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
        };
        let renderer = Box::new(Renderer::new(shared.clone(), flags.clone(), cmd_rx, ctx));
        let engine = Engine {
            output: Mutex::new(output),
            commands: Mutex::new(cmd_tx),
            controls: Mutex::new([None, None]),
            shared,
            slot: Arc::new(Mutex::new(None)),
            flags,
            side: side_tx,
            dropped: AtomicU64::new(0),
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

    fn open(&self, renderer: Box<Renderer>) -> Result<(), EngineError> {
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
        self.shared
            .channels
            .store(u32::from(output.channels()), Ordering::Release);
        self.shared.rate.store(rate, Ordering::Release);
        Ok(())
    }

    /// The output sample rate.
    pub fn rate(&self) -> u32 {
        self.shared.rate.load(Ordering::Acquire)
    }

    /// The engine time at the end of the last rendered block.
    pub fn now(&self) -> SampleTime {
        self.shared.now.load(Ordering::Acquire)
    }

    /// Loads `src` on `deck`, replacing (and later freeing, off the audio
    /// thread) what was there. The deck comes up paused at the source's start.
    pub fn load(&self, deck: DeckId, src: DeckSource) {
        let control = src.control();
        let loaded = LoadedSource::new(src, self.rate());
        lock(&self.controls)[deck.index()] = Some(control);
        self.push(Msg {
            at: At::Now,
            target: Target::Deck(deck),
            op: Op::Load(loaded),
        });
    }

    /// Sends a command for `deck`, applied on frame `at`.
    pub fn send(&self, deck: DeckId, at: At, cmd: DeckCmd) {
        let op = match cmd {
            DeckCmd::Start { ramp } => Op::Start { ramp },
            DeckCmd::Pause => Op::Pause,
            DeckCmd::Stop => Op::Stop,
            DeckCmd::Seek { frame } => {
                let control = lock(&self.controls)[deck.index()].clone();
                let Some(control) = control else { return };
                Op::Seek {
                    generation: control.seek(frame),
                }
            }
            DeckCmd::Level { db } => Op::Level {
                gain: ramp::db_to_gain(db),
            },
            DeckCmd::Fade { to, frames, curve } => Op::Fade { to, frames, curve },
            DeckCmd::Rate { ratio } => Op::Rate { ratio },
        };
        self.push(Msg {
            at,
            target: Target::Deck(deck),
            op,
        });
    }

    /// Sets the master volume (linear), ramped over 10 ms from frame `at`.
    pub fn volume(&self, at: At, linear: f32) {
        let linear = if linear.is_finite() {
            linear.max(0.0)
        } else {
            0.0
        };
        self.push(Msg {
            at,
            target: Target::Master,
            op: Op::Volume { linear },
        });
    }

    fn push(&self, msg: Msg) {
        if lock(&self.commands).push(msg).is_err() {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Commands lost because the queue was full (the output is closed or
    /// stalled).
    pub fn dropped_commands(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }

    /// The last error the output reported, if any.
    pub fn last_output_error(&self) -> Option<OutputError> {
        lock(&self.flags.last).clone()
    }

    /// Stops the output. The decks keep their state.
    pub fn close_output(&self) {
        lock(&self.output).close();
    }

    /// Closes and opens the output again, keeping every deck. After an
    /// `OutputLost` the decks come back paused.
    pub fn reopen_output(&mut self) -> Result<(), EngineError> {
        self.close_output();
        let renderer = lock(&self.slot).take().ok_or(EngineError::OutputBusy)?;
        self.flags.lost.store(false, Ordering::Release);
        self.open(renderer)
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
