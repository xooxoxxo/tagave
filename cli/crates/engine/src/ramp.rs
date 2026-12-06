//! Gain ramps. All of them advance one step per output frame and do no
//! allocation, so the callback can run them.

use crate::command::Curve;

/// dB to linear gain.
pub(crate) fn db_to_gain(db: f32) -> f32 {
    10f32.powf(db / 20.0)
}

/// The transport ramp: a 0..=1 gain stepped in whole frames, so a ramp of
/// `len` frames hits exactly 0.0 and 1.0 at its ends.
#[derive(Clone, Copy, Debug)]
pub(crate) struct TransportRamp {
    pos: u32,
    len: u32,
    dir: i8,
}

impl TransportRamp {
    pub fn new(len: u32) -> Self {
        Self {
            pos: 0,
            len: len.max(1),
            dir: 0,
        }
    }

    /// Changes the ramp length (a new output rate), keeping the gain.
    pub fn set_len(&mut self, len: u32) {
        let len = len.max(1);
        self.pos = ((u64::from(self.pos) * u64::from(len)) / u64::from(self.len)) as u32;
        self.len = len;
    }

    pub fn set_full(&mut self) {
        self.pos = self.len;
        self.dir = 0;
    }

    pub fn set_silent(&mut self) {
        self.pos = 0;
        self.dir = 0;
    }

    /// Rises from the current gain to 1.
    pub fn rise(&mut self) {
        self.dir = 1;
    }

    /// Falls from the current gain to 0.
    pub fn fall(&mut self) {
        self.dir = -1;
    }

    pub fn falling(&self) -> bool {
        self.dir < 0
    }

    /// Frames until a falling ramp reaches 0 (its last frame plays at 0.0).
    pub fn frames_to_silence(&self) -> u32 {
        self.pos
    }

    /// Advances one frame and returns that frame's gain.
    #[inline]
    pub fn next(&mut self) -> f32 {
        match self.dir {
            1 if self.pos < self.len => {
                self.pos += 1;
                if self.pos == self.len {
                    self.dir = 0;
                }
            }
            -1 if self.pos > 0 => self.pos -= 1,
            _ => {}
        }
        self.pos as f32 / self.len as f32
    }
}

/// A linear ramp between arbitrary values (the master volume). Each value is
/// computed from its index, so no error accumulates.
#[derive(Clone, Copy, Debug)]
pub(crate) struct LinearRamp {
    from: f32,
    to: f32,
    i: u32,
    len: u32,
}

impl LinearRamp {
    pub fn new(value: f32) -> Self {
        Self {
            from: value,
            to: value,
            i: 0,
            len: 0,
        }
    }

    fn value(&self) -> f32 {
        if self.i >= self.len {
            self.to
        } else {
            self.from + (self.to - self.from) * (self.i as f32 / self.len as f32)
        }
    }

    pub fn set_target(&mut self, target: f32, frames: u32) {
        self.from = self.value();
        self.to = target;
        self.i = 0;
        self.len = frames;
    }

    /// Advances one frame and returns its gain; the last frame is exactly the
    /// target.
    #[inline]
    pub fn next(&mut self) -> f32 {
        if self.i < self.len {
            self.i += 1;
        }
        self.value()
    }
}

/// The deck fade gain: moves from where it was to `to` along a curve.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Fade {
    from: f32,
    to: f32,
    frames: u32,
    i: u32,
    curve: Curve,
}

impl Fade {
    pub fn new(value: f32) -> Self {
        Self {
            from: value,
            to: value,
            frames: 0,
            i: 0,
            curve: Curve::Linear,
        }
    }

    /// Starts a fade from the current gain.
    pub fn start(&mut self, to: f32, frames: u32, curve: Curve) {
        self.from = self.value();
        self.to = to;
        self.frames = frames;
        self.i = 0;
        self.curve = curve;
    }

    pub fn value(&self) -> f32 {
        if self.i >= self.frames {
            return self.to;
        }
        let t = self.i as f32 / self.frames as f32;
        let (from, to) = (self.from, self.to);
        match self.curve {
            Curve::Linear => from + (to - from) * t,
            Curve::EqualPowerIn => from + (to - from) * (t * std::f32::consts::FRAC_PI_2).sin(),
            Curve::EqualPowerOut => to + (from - to) * (t * std::f32::consts::FRAC_PI_2).cos(),
        }
    }

    /// Advances one frame and returns that frame's gain. The first frame of a
    /// fade is one step along, the last is exactly `to`.
    #[inline]
    pub fn next(&mut self) -> f32 {
        if self.i < self.frames {
            self.i += 1;
        }
        self.value()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transport_ramp_hits_its_ends_exactly() {
        let mut r = TransportRamp::new(480);
        r.rise();
        let up: Vec<f32> = (0..480).map(|_| r.next()).collect();
        assert_eq!(up[0], 1.0 / 480.0);
        assert_eq!(up[479], 1.0);
        r.fall();
        assert_eq!(r.frames_to_silence(), 480);
        let down: Vec<f32> = (0..480).map(|_| r.next()).collect();
        assert_eq!(down[479], 0.0);
    }

    #[test]
    fn equal_power_pair_is_constant_power() {
        let (mut o, mut i) = (Fade::new(1.0), Fade::new(0.0));
        o.start(0.0, 100, Curve::EqualPowerOut);
        i.start(1.0, 100, Curve::EqualPowerIn);
        for _ in 0..100 {
            let (a, b) = (o.next(), i.next());
            assert!((a * a + b * b - 1.0).abs() < 1e-5);
        }
        assert_eq!((o.value(), i.value()), (0.0, 1.0));
    }

    #[test]
    fn minus_six_db() {
        assert!((db_to_gain(-6.0) - 0.501_187).abs() < 1e-6);
        assert_eq!(db_to_gain(0.0), 1.0);
    }
}
