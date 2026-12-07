//! The stretch stage: signalsmith-stretch, pre-rolled so its output lines up
//! with its input.
//!
//! A stretcher plays its input late: an input frame comes out
//! `input_latency + ratio · output_latency` input frames after it went in.
//! [`Stretch::preroll`] removes that delay instead of living with it: given
//! the input from the position that should play next, it primes the
//! stretcher (signalsmith's `seek` for the analysis history, then
//! `output_latency` frames of output thrown away), so the next output frame
//! is that position. The caller keeps the pre-rolled frames: they are inside
//! the stretcher but not yet heard (see `deck`).
//!
//! Real-time rules: every buffer is allocated in [`Stretch::new`]; `process`,
//! `preroll` and `reset` never allocate in Rust, and the C++ stretcher works
//! inside the buffers it sized when it was configured.

use signalsmith_stretch::Stretch as Signalsmith;

thread_local! {
    static PREROLLS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// Pre-rolls run on the calling thread so far (for tests: an offline
/// output renders on the test's own thread).
#[doc(hidden)]
pub fn preroll_count() -> u64 {
    PREROLLS.with(|n| n.get())
}

/// Output frames one pre-roll pass throws away at most.
const PASS: usize = 1024;

/// A stereo time stretcher.
pub struct Stretch {
    inner: Signalsmith,
    in_lat: usize,
    out_lat: usize,
    discard: Box<[f32]>,
}

impl Stretch {
    /// A stretcher for stereo audio at `rate` (allocates; call it off the
    /// audio thread).
    pub fn new(rate: u32) -> Self {
        let inner = Signalsmith::preset_default(2, rate.max(1));
        let in_lat = inner.input_latency();
        let out_lat = inner.output_latency();
        Self {
            inner,
            in_lat,
            out_lat,
            discard: vec![0.0; PASS * 2].into_boxed_slice(),
        }
    }

    /// The stretcher's delay at ratio 1.0, in frames: what
    /// [`preroll_frames`](Self::preroll_frames)`(1.0)` takes out.
    pub fn latency_frames(&self) -> usize {
        self.preroll_frames(1.0)
    }

    /// Input frames inside the stretcher at `ratio`: `input_latency +
    /// ratio · output_latency`. [`preroll`](Self::preroll) takes this many.
    pub fn preroll_frames(&self, ratio: f64) -> usize {
        self.in_lat + (ratio * self.out_lat as f64).round() as usize
    }

    /// Starts the stretcher at a position: `input` holds
    /// [`preroll_frames`](Self::preroll_frames)`(ratio)` interleaved stereo
    /// frames from that position on. The next [`process`](Self::process)
    /// output starts with the first of them; feed it the input that follows.
    pub fn preroll(&mut self, input: &[f32], ratio: f64) {
        PREROLLS.with(|n| n.set(n.get() + 1));
        self.inner.reset();
        let frames = input.len() / 2;
        let seek = self.in_lat.min(frames);
        self.inner.seek(&input[..seek * 2], ratio);
        // The rest goes through at `ratio` into exactly `out_lat` frames of
        // output, which are thrown away.
        let rest = &input[seek * 2..];
        let rest_frames = rest.len() / 2;
        let mut done_in = 0;
        let mut done_out = 0;
        while done_out < self.out_lat {
            let out = (self.out_lat - done_out).min(PASS);
            let end_in = ((done_out + out) * rest_frames).div_ceil(self.out_lat.max(1));
            let end_in = end_in.min(rest_frames);
            let inp = &rest[done_in * 2..end_in * 2];
            self.inner.process(inp, &mut self.discard[..out * 2]);
            done_in = end_in;
            done_out += out;
        }
    }

    /// Stretches interleaved stereo `input` into `output`: the frame counts
    /// set the ratio (`input ≈ output · ratio`).
    pub fn process(&mut self, input: &[f32], output: &mut [f32]) {
        self.inner.process(input, output);
    }

    /// The input frames a stretcher holds before it has analysed them.
    pub fn input_latency(&self) -> usize {
        self.in_lat
    }

    /// The output frames a stretcher holds after synthesis.
    pub fn output_latency(&self) -> usize {
        self.out_lat
    }

    /// Writes out the synthesised output still inside the stretcher
    /// (`output` holds [`output_latency`](Self::output_latency) frames), and
    /// clears it. Feed `input_latency` frames of silence first so the last
    /// real input has been analysed.
    pub fn flush(&mut self, output: &mut [f32]) {
        self.inner.flush(output);
    }

    /// Clears the stretcher.
    pub fn reset(&mut self) {
        self.inner.reset();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A 1 kHz carrier whose level steps between 0.1 and 0.5 every 2400
    /// frames, with 240-frame raised-cosine edges. Rising edges are centred
    /// on multiples of 4800.
    pub(crate) fn signal(i: usize) -> f32 {
        let p = (i % 4800) as f64;
        let ramp = |x: f64| 0.5 - 0.5 * (std::f64::consts::PI * x / 240.0).cos();
        let level = if p < 120.0 {
            0.1 + 0.4 * ramp(p + 120.0)
        } else if p < 2280.0 {
            0.5
        } else if p < 2520.0 {
            0.5 - 0.4 * ramp(p - 2280.0)
        } else if p > 4680.0 {
            0.1 + 0.4 * ramp(p - 4680.0)
        } else {
            0.1
        };
        (level * (i as f64 * std::f64::consts::TAU * 1000.0 / 48_000.0).sin()) as f32
    }

    /// Output frames where the level crosses 0.3 upwards (96-frame RMS
    /// envelope; the carrier's rms at level 0.3 is 0.212).
    pub(crate) fn rises(out: &[f32]) -> Vec<f64> {
        let env: Vec<f64> = (0..out.len().saturating_sub(96))
            .map(|k| {
                let e: f64 = out[k..k + 96].iter().map(|v| f64::from(*v).powi(2)).sum();
                (e / 96.0).sqrt() * std::f64::consts::SQRT_2
            })
            .collect();
        env.windows(2)
            .enumerate()
            .filter(|(_, w)| w[0] < 0.3 && w[1] >= 0.3)
            .map(|(k, _)| k as f64 + 48.0)
            .collect()
    }

    /// Plays from `start` at `ratio` after a pre-roll; returns the output.
    fn play(ratio: f64, start: usize) -> Vec<f32> {
        let mut s = Stretch::new(48_000);
        let d = s.preroll_frames(ratio);
        let pre: Vec<f32> = (start..start + d).flat_map(|i| [signal(i), 0.0]).collect();
        s.preroll(&pre, ratio);
        let mut read = start + d;
        let mut frac = 0.0;
        let mut out = Vec::new();
        let mut block = vec![0.0f32; 512 * 2];
        for _ in 0..60 {
            let want = frac + 512.0 * ratio;
            let need = want.floor() as usize;
            frac = want - need as f64;
            let inp: Vec<f32> = (read..read + need).flat_map(|i| [signal(i), 0.0]).collect();
            read += need;
            s.process(&inp, &mut block);
            out.extend(block.chunks(2).map(|f| f[0]));
        }
        out
    }

    /// After a pre-roll, level edges come out where the read head says:
    /// within 1 ms for ratios near 1, 4 ms at 1.5 (the envelope follower's
    /// own bias is about 7 frames).
    #[test]
    fn preroll_aligns_output_with_input() {
        for (ratio, tol) in [(1.0, 48.0), (1.05, 48.0), (0.9, 48.0), (1.5, 192.0)] {
            let start = 10_000;
            let out = play(ratio, start);
            let edges = rises(&out);
            assert!(edges.len() >= 4, "ratio {ratio}: {edges:?}");
            for x in edges {
                let src = start as f64 + x * ratio;
                let off = src - (src / 4800.0).round() * 4800.0;
                assert!(off.abs() <= tol, "ratio {ratio}: edge {off:.1} frames off");
            }
        }
    }
}
