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
    /// The output device failed. Every deck is paused; reopen the output
    /// with `Engine::reopen_output`.
    OutputLost,
}

/// The receiving end of the engine's events. Poll it from a normal thread.
///
/// Callback events travel on a fixed ring of 1024: a reader that falls that
/// far behind loses the newest ones (the callback never waits).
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
