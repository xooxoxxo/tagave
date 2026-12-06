//! The audio output: the trait a device implements, and an offline output
//! for tests.

use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};

use crate::events::EngineEvent;

/// The render closure: fills an interleaved buffer of `channels()` channels.
pub type RenderFn = Box<dyn FnMut(&mut [f32]) + Send>;

/// An audio device.
///
/// Contract:
/// - `open` starts calling `render` from its audio thread and returns the
///   sample rate. It may call `render` before `open` returns.
/// - Later failures go to `errors` (from a normal thread, never from inside
///   the render closure).
/// - `close` stops the callbacks and drops the render closure on the calling
///   thread. The engine gets its state back through that drop, so an output
///   that keeps the closure cannot be reopened.
pub trait Output: Send {
    fn open(&mut self, render: RenderFn, errors: ErrorTx) -> Result<u32, OutputError>;
    fn close(&mut self);
    fn channels(&self) -> u16;
}

/// Why an output failed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OutputError {
    /// No usable device.
    NoDevice,
    /// The device refused the configuration.
    Config(String),
    /// The stream failed while running.
    Stream(String),
}

impl fmt::Display for OutputError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            OutputError::NoDevice => write!(f, "no audio output device"),
            OutputError::Config(e) => write!(f, "audio output configuration failed: {e}"),
            OutputError::Stream(e) => write!(f, "audio output stream failed: {e}"),
        }
    }
}

impl std::error::Error for OutputError {}

/// Flags an `ErrorTx` shares with the engine and the render callback.
#[derive(Default)]
pub(crate) struct ErrorFlags {
    /// The output has failed since it was last opened (sticky until reopen).
    pub lost: AtomicBool,
    /// The callback must pause every deck at its next block.
    pub pause: AtomicBool,
    /// The last error, for diagnostics.
    pub last: Mutex<Option<OutputError>>,
}

/// Where an output reports failures after `open` has returned. Each failure
/// pauses every deck; the first one per open also sends
/// `EngineEvent::OutputLost`.
///
/// Call it from a normal thread (a device error callback), not from inside
/// the render closure: it locks and may allocate.
#[derive(Clone)]
pub struct ErrorTx {
    pub(crate) events: mpsc::Sender<EngineEvent>,
    pub(crate) flags: Arc<ErrorFlags>,
}

impl ErrorTx {
    pub fn send(&self, err: OutputError) {
        if let Ok(mut last) = self.flags.last.lock() {
            *last = Some(err);
        }
        self.flags.pause.store(true, Ordering::Release);
        if !self.flags.lost.swap(true, Ordering::AcqRel) {
            let _ = self.events.send(EngineEvent::OutputLost);
        }
    }
}

/// A stereo output that renders only when asked: for tests and for
/// rendering to a file.
///
/// Clones share the open render closure, so a test keeps one clone and gives
/// the engine another. (The brief's `OfflineOutput { rate }` literal cannot
/// work for that reason: build it with [`OfflineOutput::new`].)
#[derive(Clone)]
pub struct OfflineOutput {
    pub rate: u32,
    render: Arc<Mutex<Option<RenderFn>>>,
}

impl OfflineOutput {
    pub fn new(rate: u32) -> Self {
        Self {
            rate,
            render: Arc::new(Mutex::new(None)),
        }
    }

    /// Renders `frames` stereo frames. Silence while closed.
    pub fn render(&mut self, frames: usize) -> Vec<f32> {
        let mut buf = vec![0.0; frames * 2];
        self.render_into(&mut buf);
        buf
    }

    /// Renders into `buf` (interleaved stereo) without allocating.
    pub fn render_into(&mut self, buf: &mut [f32]) {
        let mut slot = self.render.lock().unwrap_or_else(|p| p.into_inner());
        match slot.as_mut() {
            Some(render) => render(buf),
            None => buf.fill(0.0),
        }
    }
}

impl Output for OfflineOutput {
    fn open(&mut self, render: RenderFn, _errors: ErrorTx) -> Result<u32, OutputError> {
        *self.render.lock().unwrap_or_else(|p| p.into_inner()) = Some(render);
        Ok(self.rate)
    }

    fn close(&mut self) {
        let old = self.render.lock().unwrap_or_else(|p| p.into_inner()).take();
        drop(old);
    }

    fn channels(&self) -> u16 {
        2
    }
}
