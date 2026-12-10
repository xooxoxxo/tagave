//! Sample-rate conversion to the output rate, on the decode thread.
//!
//! A windowed-sinc resampler (rubato's `Async` sinc, 128 taps, Blackman-Harris,
//! cubic interpolation of a 256× oversampled table) over interleaved stereo.
//!
//! Two things matter for gapless playback and seeking:
//!
//! - **Alignment.** Output frame `n` is source frame `n · in / out`, to well
//!   under a frame: the filter delay is removed exactly, not rounded.
//! - **Edges.** A sinc filter needs input on both sides of each frame. At
//!   the start (and after a seek) and at the end of a stream there is none,
//!   and zeros there would bend the first and last few milliseconds. The
//!   stream is extended by an odd reflection around its first and last frame
//!   (`2·x₀ − x₋ₖ`), which keeps the level and the slope at the edge, so two
//!   tracks cut from one signal join without a step.
//!
//! The length is exact: `round(input_frames · out / in)` output frames.

use rubato::audioadapter_buffers::direct::InterleavedSlice;
use rubato::{
    Async, FixedAsync, Resampler as _, SincInterpolationParameters, SincInterpolationType,
    WindowFunction,
};

const CHANNELS: usize = 2;
/// Input frames per resampler call.
const CHUNK: usize = 1024;
const SINC_LEN: usize = 128;
/// The filter's delay: input frame 0 comes out at output position
/// `DELAY_IN · out / in − 1` (measured; `a_ramp_stays_straight_and_aligned`
/// pins it).
const DELAY_IN: usize = SINC_LEN / 2;
/// The reflected edge covers at least this many input frames (well past the
/// filter's half length, even when downsampling 2:1).
const MIN_EDGE: usize = 256;
/// Longer edges are not worth it: at rate pairs that need them the edge is
/// left at zero (and the start is aligned to the nearest frame).
const MAX_EDGE: usize = 16_384;

fn gcd(a: u64, b: u64) -> u64 {
    if b == 0 { a } else { gcd(b, a % b) }
}

/// Resamples interleaved stereo from one rate to another.
pub(crate) struct Resampler {
    rs: Async<f32>,
    in_rate: u64,
    out_rate: u64,
    /// Input frames of reflected edge put before the stream.
    edge: usize,
    started: bool,
    /// Input waiting for the resampler (interleaved).
    pending: Vec<f32>,
    /// The last `edge + 1` input frames, for the end reflection.
    tail: Vec<f32>,
    in_frames: u64,
    out_frames: u64,
    /// Output frames still to drop (filter delay and the start edge).
    skip: u64,
    scratch: Vec<f32>,
}

impl Resampler {
    pub fn new(in_rate: u32, out_rate: u32) -> Result<Self, String> {
        let ratio = f64::from(out_rate) / f64::from(in_rate);
        let params = SincInterpolationParameters::new(SINC_LEN, WindowFunction::BlackmanHarris2)
            .oversampling_factor(256)
            .interpolation(SincInterpolationType::Cubic);
        let rs = Async::<f32>::new_sinc(ratio, 1.0, &params, CHUNK, CHANNELS, FixedAsync::Input)
            .map_err(|e| e.to_string())?;
        let (inr, outr) = (u64::from(in_rate), u64::from(out_rate));
        // The edge plus the filter delay must be a whole number of output
        // frames, so the cut lands exactly on input frame 0.
        let base = (inr / gcd(inr, outr)) as usize;
        let span = (MIN_EDGE + DELAY_IN).div_ceil(base) * base;
        let edge = if span <= MAX_EDGE { span - DELAY_IN } else { 0 };
        let scratch = vec![0.0; rs.output_frames_max() * CHANNELS];
        Ok(Self {
            rs,
            in_rate: inr,
            out_rate: outr,
            edge,
            started: false,
            pending: Vec::with_capacity((CHUNK + edge) * 2 * CHANNELS),
            tail: Vec::with_capacity((edge + 1) * CHANNELS),
            in_frames: 0,
            out_frames: 0,
            skip: 0,
            scratch,
        })
    }

    /// Takes interleaved stereo input; appends what is ready to `out`.
    pub fn push(&mut self, input: &[f32], out: &mut Vec<f32>) -> Result<(), String> {
        self.in_frames += (input.len() / CHANNELS) as u64;
        self.keep_tail(input);
        self.pending.extend_from_slice(input);
        if !self.started {
            if self.pending.len() / CHANNELS <= self.edge {
                return Ok(());
            }
            self.start();
        }
        self.run(out, u64::MAX)
    }

    /// The input has ended: flushes the rest, so the output holds exactly
    /// `round(input · out / in)` frames.
    pub fn finish(&mut self, out: &mut Vec<f32>) -> Result<(), String> {
        if !self.started {
            self.start();
        }
        let expected = (self.in_frames * self.out_rate + self.in_rate / 2) / self.in_rate;
        // Odd reflection around the last frame.
        let frames = self.tail.len() / CHANNELS;
        if frames >= 2 {
            let last = frames - 1;
            let k = self.edge.min(last);
            for j in 1..=k {
                for c in 0..CHANNELS {
                    let x =
                        2.0 * self.tail[last * CHANNELS + c] - self.tail[(last - j) * CHANNELS + c];
                    self.pending.push(x);
                }
            }
        }
        let mut guard = 0;
        while self.out_frames < expected {
            let need = self.rs.input_frames_next() * CHANNELS;
            if self.pending.len() < need {
                self.pending.resize(need, 0.0);
            }
            self.run(out, expected)?;
            guard += 1;
            if guard > 1000 {
                return Err("the resampler did not flush".into());
            }
        }
        Ok(())
    }

    /// Starts over (after a seek): the next input is a new stream.
    pub fn reset(&mut self) {
        self.rs.reset();
        self.pending.clear();
        self.tail.clear();
        self.started = false;
        self.in_frames = 0;
        self.out_frames = 0;
        self.skip = 0;
    }

    /// Puts the reflected start edge before the pending input.
    fn start(&mut self) {
        self.started = true;
        let frames = self.pending.len() / CHANNELS;
        if self.edge > 0 && frames > self.edge {
            let mut ext = Vec::with_capacity(self.edge * CHANNELS + self.pending.len());
            for k in (1..=self.edge).rev() {
                for c in 0..CHANNELS {
                    ext.push(2.0 * self.pending[c] - self.pending[k * CHANNELS + c]);
                }
            }
            ext.extend_from_slice(&self.pending);
            self.pending = ext;
            self.skip = ((self.edge + DELAY_IN) as u64 * self.out_rate) / self.in_rate - 1;
        } else {
            // Too short for an edge (or no exact edge at this rate pair).
            let d = DELAY_IN as u64 * self.out_rate;
            self.skip = ((d + self.in_rate / 2) / self.in_rate).saturating_sub(1);
        }
    }

    fn run(&mut self, out: &mut Vec<f32>, limit: u64) -> Result<(), String> {
        loop {
            let need = self.rs.input_frames_next();
            let have = self.pending.len() / CHANNELS;
            if have < need {
                return Ok(());
            }
            let input = InterleavedSlice::new(&self.pending[..], CHANNELS, have)
                .map_err(|e| e.to_string())?;
            let cap = self.scratch.len() / CHANNELS;
            let mut output = InterleavedSlice::new_mut(&mut self.scratch[..], CHANNELS, cap)
                .map_err(|e| e.to_string())?;
            let (nin, nout) = self
                .rs
                .process_into_buffer(&input, &mut output, None)
                .map_err(|e| e.to_string())?;
            self.pending.drain(..nin * CHANNELS);
            let mut produced = &self.scratch[..nout * CHANNELS];
            let drop = (self.skip.min(nout as u64)) as usize;
            self.skip -= drop as u64;
            produced = &produced[drop * CHANNELS..];
            let room = limit.saturating_sub(self.out_frames) as usize;
            let take = room.min(produced.len() / CHANNELS);
            out.extend_from_slice(&produced[..take * CHANNELS]);
            self.out_frames += take as u64;
            if self.out_frames >= limit {
                return Ok(());
            }
        }
    }

    fn keep_tail(&mut self, input: &[f32]) {
        let keep = (self.edge + 1) * CHANNELS;
        if input.len() >= keep {
            self.tail.clear();
            self.tail.extend_from_slice(&input[input.len() - keep..]);
        } else {
            self.tail.extend_from_slice(input);
            if self.tail.len() > keep {
                self.tail.drain(..self.tail.len() - keep);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resample(input: &[f32], in_rate: u32, out_rate: u32, block: usize) -> Vec<f32> {
        let mut r = Resampler::new(in_rate, out_rate).unwrap();
        let mut out = Vec::new();
        for chunk in input.chunks(block * 2) {
            r.push(chunk, &mut out).unwrap();
        }
        r.finish(&mut out).unwrap();
        out
    }

    #[test]
    fn length_is_exact() {
        for (a, b, n) in [
            (44_100, 48_000, 44_100),
            (48_000, 44_100, 48_000),
            (96_000, 48_000, 12_345),
            (22_050, 48_000, 100),
        ] {
            let input = vec![0.25f32; n * 2];
            let out = resample(&input, a, b, 777);
            let expected = (n as u64 * b as u64 + a as u64 / 2) / a as u64;
            assert_eq!(out.len() / 2, expected as usize, "{a} -> {b}");
        }
    }

    #[test]
    fn a_ramp_stays_straight_and_aligned() {
        // A straight line goes through a linear filter unchanged; the odd
        // reflection keeps it straight at both edges too.
        for (a, b) in [(44_100, 48_000), (48_000, 44_100), (96_000, 48_000)] {
            let n = 20_000;
            let input: Vec<f32> = (0..n).flat_map(|i| [i as f32 / n as f32, 0.5]).collect();
            let out = resample(&input, a, b, 1000);
            let step = f64::from(a) / f64::from(b);
            for (k, f) in out.chunks(2).enumerate() {
                // In source frames: output frame k is source frame k · in / out.
                // (The filter's gain at DC is 1 within a few parts per
                // million, which shows on a ramp this long.)
                let want = k as f64 * step;
                let got = f64::from(f[0]) * n as f64;
                assert!(
                    (got - want).abs() < 0.05 + want * 2e-5,
                    "{a} -> {b}: frame {k}: {got} vs {want}"
                );
                assert!((f[1] - 0.5).abs() < 1e-4, "frame {k}: dc {}", f[1]);
            }
        }
    }

    #[test]
    fn reset_starts_a_new_stream() {
        let mut r = Resampler::new(44_100, 48_000).unwrap();
        let mut out = Vec::new();
        r.push(&vec![1.0; 4000 * 2], &mut out).unwrap();
        r.reset();
        out.clear();
        r.push(&vec![0.5; 4000 * 2], &mut out).unwrap();
        r.finish(&mut out).unwrap();
        assert_eq!(out.len() / 2, (4000 * 48_000 + 22_050) / 44_100);
        assert!(
            out.iter().all(|&v| (v - 0.5).abs() < 1e-3),
            "no trace of the old stream"
        );
    }
}
