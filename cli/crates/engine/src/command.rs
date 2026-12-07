//! Commands sent from the control side to the render callback.

use crate::time::At;

/// One of the two decks.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum DeckId {
    A,
    B,
}

impl DeckId {
    pub(crate) fn index(self) -> usize {
        match self {
            DeckId::A => 0,
            DeckId::B => 1,
        }
    }

    pub(crate) const ALL: [DeckId; 2] = [DeckId::A, DeckId::B];
}

/// A command for one deck. See the crate docs for the ramp rules.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum DeckCmd {
    /// Play. `ramp: true` fades in over 10 ms; the gapless handover uses
    /// `ramp: false` so the first frame plays at full level.
    Start { ramp: bool },
    /// Ramp out over 10 ms, then hold the position.
    Pause,
    /// Ramp out over 10 ms, then unload the source (it leaves on the drop
    /// queue; the feeder sees its consumer abandoned).
    Stop,
    /// Ramp out over 10 ms, jump to `frame` (source frames), ramp back in
    /// when the first frame of the new position arrives.
    Seek { frame: u64 },
    /// Deck level in dB, applied on the stamped frame without a ramp.
    Level { db: f32 },
    /// Move the fade gain from its current value to `to` over `frames`.
    /// `frames: 0` sets it at once.
    Fade { to: f32, frames: u32, curve: Curve },
    /// Playback rate: source frames per output frame, pitch kept. Exactly
    /// 1.0 bypasses the stretcher. Clamped to `0.25..=4.0`.
    ///
    /// Changing from one ratio to another while the deck is already
    /// stretching leaves the audio behind the deck's position by
    /// `output_latency × (current ratio − pre-roll ratio)` source frames
    /// (ahead when negative). The pre-roll ratio is the one in force when
    /// the stretcher was last primed: on entering stretch mode, or after a
    /// seek, a load or an underrun. `output_latency` is 60 ms, so 1.05 to
    /// 1.10 is 3 ms. The error stays until the next pre-roll and does not
    /// add up over several changes. `Position` events are off by it, and
    /// `Ended` comes that much early (late when negative) against the audio.
    Rate { ratio: f64 },
    /// Forget this deck's starts and fades that were sent earlier and whose
    /// frame has not come: a pause calls back a stamped handover with it. One
    /// that has already applied stays, so send `Pause` after it. Its own time
    /// (`at`) is ignored: it acts at the start of the next block.
    Cancel,
}

/// The shape of a fade.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Curve {
    Linear,
    /// `sin(t·π/2)`: pairs with `EqualPowerOut` for a constant-power crossfade.
    EqualPowerIn,
    /// `cos(t·π/2)`.
    EqualPowerOut,
}

/// What the callback receives on the command ring.
pub(crate) struct Msg {
    pub at: At,
    pub target: Target,
    pub op: Op,
    /// The output-loss count when the command was sent: starts and fades
    /// sent before a loss are dropped, so no deck starts by itself after a
    /// reopen.
    pub lost: u32,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Target {
    Deck(DeckId),
    Master,
}

/// A command as the callback applies it: seeks already carry their generation
/// and loads carry the prepared source.
pub(crate) enum Op {
    Start {
        ramp: bool,
    },
    Pause,
    Stop,
    /// `epoch` names the load the seek was issued against; a seek for a
    /// replaced source is dropped.
    Seek {
        generation: u64,
        epoch: u64,
    },
    Level {
        gain: f32,
    },
    Fade {
        to: f32,
        frames: u32,
        curve: Curve,
    },
    Rate {
        ratio: f64,
    },
    /// Handled as it leaves the command ring; never waits for a frame.
    Cancel,
    Load {
        src: crate::deck::LoadedSource,
        epoch: u64,
    },
    Volume {
        linear: f32,
    },
}

impl Op {
    /// Starts and fades: dropped when they were sent before an output loss.
    pub(crate) fn starts_sound(&self) -> bool {
        matches!(self, Op::Start { .. } | Op::Fade { .. })
    }
}
