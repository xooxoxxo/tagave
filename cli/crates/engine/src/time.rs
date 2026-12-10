//! The engine clock.

/// Frames since the engine started, at the output rate.
///
/// The render callback advances it by the number of frames it writes, so it
/// is the time of the next frame the output will play.
pub type SampleTime = u64;

/// When a command takes effect.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum At {
    /// At the start of the next render block.
    Now,
    /// On this exact frame. A time already in the past means the next block.
    Sample(SampleTime),
}

/// The length of a transport or master ramp: 10 ms of the output rate.
pub(crate) fn ramp_frames(rate: u32) -> u32 {
    (rate / 100).max(1)
}
