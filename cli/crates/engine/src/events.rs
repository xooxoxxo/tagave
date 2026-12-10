//! Events from the engine to its owner.

use std::sync::mpsc;

use crate::command::DeckId;
use crate::time::SampleTime;

/// Something that happened in the engine.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum EngineEvent {
    /// The deck started playing on frame `at`.
    Started { deck: DeckId, at: SampleTime },
    /// The deck's next source frame is `frame` at engine time `at`. Sent at
    /// most every 50 ms per playing deck.
    Position {
        deck: DeckId,
        frame: u64,
        at: SampleTime,
    },
    /// The source ran out (its `total_frames`, or the feeder's end mark);
    /// `at` is the first frame of silence. The deck is now paused.
    Ended { deck: DeckId, at: SampleTime },
    /// A playing deck found no data. Sent once per dry spell.
    Underrun { deck: DeckId },
    /// The first frame of seek `generation` reached the deck; older frames
    /// will never play.
    SeekDone { deck: DeckId, generation: u64 },
    /// Seek `generation` could not be done (the source cannot seek, or the
    /// seek failed). The deck stays silent and sends `Ended` right after:
    /// that `Ended` is this failure, not the end of the track.
    SeekFailed { deck: DeckId, generation: u64 },
    /// The output device failed. Every deck is paused; reopen the output
    /// with `Engine::reopen_output`.
    OutputLost,
}

/// The receiving end of the engine's events.
///
/// Polling only: `try_recv` never blocks and there is no wake-up, so the
/// owner (the C6 daemon) polls it on a timer, every 10–50 ms.
///
/// - Callback events travel on a fixed ring of 1024 that the callback never
///   waits on. `Position` events stop while fewer than 64 slots are free, so
///   `Started`, `Ended`, `Underrun` and `SeekDone` always have room unless the
///   reader stops reading for good.
/// - `OutputLost` travels on a separate channel and is returned first, so it
///   can arrive before `Ended` or other events that happened earlier.
pub struct EventRx {
    pub(crate) rt: rtrb::Consumer<EngineEvent>,
    pub(crate) side: mpsc::Receiver<EngineEvent>,
}

impl EventRx {
    /// The next event, if there is one. Output failures come first.
    pub fn try_recv(&mut self) -> Option<EngineEvent> {
        if let Ok(e) = self.side.try_recv() {
            return Some(e);
        }
        self.rt.pop().ok()
    }
}
