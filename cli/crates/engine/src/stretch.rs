//! The stretch stage: signalsmith-stretch with a delayed bypass.
//!
//! [`Stretch`] wraps `signalsmith_stretch::Stretch` (`preset_default`,
//! stereo) and adds a bypass for a ratio of exactly 1.0. The bypass is a
//! delay line of [`Stretch::latency_frames`], so both paths put out a given
//! input frame at the same time and the ratio can pass through 1.0 while
//! playing without a jump:
//!
//! - At 1.0 the output is the input, bit for bit, delayed by the latency.
//!   The stretcher still sees every input frame (its output is discarded),
//!   so it is primed when the ratio leaves 1.0.
//! - At any other ratio the stretcher plays, and the delay line keeps
//!   recording the input, so it holds the right frames when the ratio
//!   returns to 1.0.
//!
//! The deck owns one per loaded source. A deck that has never left 1.0 does
//! not use it at all: it reads the source directly, with no latency, so its
//! stamped commands land on their exact frame (see `deck`).
//!
//! Real-time rules: every buffer is allocated in [`Stretch::new`]. `process`
//! and `reset` never allocate in Rust; the C++ stretcher works inside the
//! buffers it sized when it was configured.

use signalsmith_stretch::Stretch as Signalsmith;

/// Frames one `process` call may pass at most; longer calls are split.
const PASS: usize = 1024;

/// A stereo time stretcher with a latency-matched bypass.
pub struct Stretch {
    inner: Signalsmith,
    latency: usize,
    /// Interleaved stereo ring of `latency` frames: the last input frames.
    delay: Box<[f32]>,
    pos: usize,
    /// Where the stretcher's output goes while the bypass plays.
    discard: Box<[f32]>,
}

impl Stretch {
    /// A stretcher for stereo audio at `rate` (allocates; call it off the
    /// audio thread).
    pub fn new(rate: u32) -> Self {
        let inner = Signalsmith::preset_default(2, rate.max(1));
        let latency = inner.input_latency() + inner.output_latency();
        Self {
            inner,
            latency,
            delay: vec![0.0; latency * 2].into_boxed_slice(),
            pos: 0,
            discard: vec![0.0; PASS * 2].into_boxed_slice(),
        }
    }

    /// The delay, in frames, between an input frame and its output, on both
    /// paths (input latency plus output latency of the stretcher).
    pub fn latency_frames(&self) -> usize {
        self.latency
    }

    /// Stretches interleaved stereo `input` into `output`. At a `ratio` of
    /// exactly 1.0 the two must hold the same frame count and `output` is
    /// `input` delayed by [`latency_frames`](Self::latency_frames). At other
    /// ratios the frame counts set the stretch (`input` ≈ `output · ratio`).
    pub fn process(&mut self, input: &[f32], output: &mut [f32], ratio: f64) {
        if ratio == 1.0 {
            debug_assert_eq!(input.len(), output.len());
            let n = input.len().min(output.len());
            for inp in input[..n].chunks(PASS * 2) {
                let discard = &mut self.discard[..inp.len()];
                self.inner.process(inp, discard);
            }
            self.bypass(&input[..n], &mut output[..n]);
            output[n..].fill(0.0);
        } else {
            self.inner.process(input, &mut *output);
            self.record(input);
        }
    }

    /// Clears the stretcher and the delay line (after a seek or a load).
    pub fn reset(&mut self) {
        self.inner.reset();
        self.delay.fill(0.0);
        self.pos = 0;
    }

    fn bypass(&mut self, input: &[f32], output: &mut [f32]) {
        if self.latency == 0 {
            output.copy_from_slice(input);
            return;
        }
        let (input, _) = input.as_chunks::<2>();
        let (output, _) = output.as_chunks_mut::<2>();
        for (i, o) in input.iter().zip(output.iter_mut()) {
            let at = self.pos * 2;
            o[0] = self.delay[at];
            o[1] = self.delay[at + 1];
            self.delay[at] = i[0];
            self.delay[at + 1] = i[1];
            self.pos = (self.pos + 1) % self.latency;
        }
    }

    fn record(&mut self, input: &[f32]) {
        if self.latency == 0 {
            return;
        }
        for i in input.as_chunks::<2>().0 {
            let at = self.pos * 2;
            self.delay[at] = i[0];
            self.delay[at + 1] = i[1];
            self.pos = (self.pos + 1) % self.latency;
        }
    }
}
