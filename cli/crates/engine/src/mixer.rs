//! The render callback: applies stamped commands on their exact frame, runs
//! both decks, sums them and applies the master volume.

use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};

use rtrb::Consumer;

use crate::command::{DeckId, Msg, Op, Target};
use crate::deck::{Ctx, Deck, MAX_CHUNK};
use crate::output::ErrorFlags;
use crate::ramp::LinearRamp;
use crate::time::{At, SampleTime, ramp_frames};

/// Commands the callback holds while they wait for their frame.
pub(crate) const PENDING: usize = 256;

/// State the control side reads without a lock.
#[derive(Default)]
pub(crate) struct Shared {
    pub now: AtomicU64,
    /// 0 while the output is opening: the callback renders silence.
    pub rate: AtomicU32,
    pub channels: AtomicU32,
}

struct Pending {
    time: SampleTime,
    seq: u64,
    target: Target,
    op: Op,
}

/// Everything the callback owns. Built and sized on the control thread;
/// `render` never allocates, frees, locks or makes a syscall.
pub(crate) struct Renderer {
    shared: Arc<Shared>,
    flags: Arc<ErrorFlags>,
    commands: Consumer<Msg>,
    /// Fixed length `PENDING`; slots are filled and emptied, never pushed.
    pending: Vec<Option<Pending>>,
    pending_len: usize,
    seq: u64,
    decks: [Deck; 2],
    master: LinearRamp,
    ctx: Ctx,
    deck_buf: Box<[f32]>,
    mix_buf: Box<[f32]>,
    now: SampleTime,
    rate: u32,
    ramp_len: u32,
}

impl Renderer {
    pub fn new(
        shared: Arc<Shared>,
        flags: Arc<ErrorFlags>,
        commands: Consumer<Msg>,
        ctx: Ctx,
    ) -> Self {
        let ramp_len = ramp_frames(0);
        Self {
            shared,
            flags,
            commands,
            pending: (0..PENDING).map(|_| None).collect(),
            pending_len: 0,
            seq: 0,
            decks: DeckId::ALL.map(|id| Deck::new(id, ramp_len)),
            master: LinearRamp::new(1.0),
            ctx,
            deck_buf: vec![0.0; MAX_CHUNK * 2].into_boxed_slice(),
            mix_buf: vec![0.0; MAX_CHUNK * 2].into_boxed_slice(),
            now: 0,
            rate: 0,
            ramp_len,
        }
    }

    /// The render callback body: fills `out` (interleaved, `channels` wide).
    pub fn render(&mut self, out: &mut [f32]) {
        let ch = self.shared.channels.load(Ordering::Acquire) as usize;
        let rate = self.shared.rate.load(Ordering::Acquire);
        if ch == 0 || rate == 0 {
            out.fill(0.0);
            return;
        }
        if rate != self.rate {
            self.rate = rate;
            self.ramp_len = ramp_frames(rate);
            for d in &mut self.decks {
                d.set_ramp_len(self.ramp_len);
            }
        }
        if self.flags.pause.swap(false, Ordering::AcqRel) {
            for d in &mut self.decks {
                d.hard_pause(&mut self.ctx);
            }
        }
        self.drain();

        let frames = out.len() / ch;
        let mut done = 0;
        while done < frames {
            let t0 = self.now;
            self.apply_due(t0);
            let mut n = (frames - done).min(MAX_CHUNK);
            if let Some(next) = self.next_time_after(t0) {
                n = n.min((next - t0) as usize);
            }
            self.mix(&mut out[done * ch..(done + n) * ch], n, ch, t0);
            self.now += n as u64;
            done += n;
        }
        out[frames * ch..].fill(0.0);

        let interval = u64::from(self.rate / 20).max(1);
        for d in &mut self.decks {
            d.report_position(self.now, interval, &mut self.ctx);
        }
        self.shared.now.store(self.now, Ordering::Release);
    }

    /// Moves queued commands into the pending slots.
    fn drain(&mut self) {
        while self.pending_len < PENDING {
            let Ok(msg) = self.commands.pop() else { break };
            let time = match msg.at {
                At::Now => self.now,
                At::Sample(t) => t,
            };
            if let Some(slot) = self.pending.iter_mut().find(|s| s.is_none()) {
                *slot = Some(Pending {
                    time,
                    seq: self.seq,
                    target: msg.target,
                    op: msg.op,
                });
                self.seq += 1;
                self.pending_len += 1;
            }
        }
    }

    /// Applies every command due at or before `t0`, in (time, send order).
    fn apply_due(&mut self, t0: SampleTime) {
        loop {
            let mut best: Option<(usize, SampleTime, u64)> = None;
            for (i, slot) in self.pending.iter().enumerate() {
                let Some(p) = slot else { continue };
                if p.time > t0 || best.is_some_and(|(_, t, s)| (t, s) <= (p.time, p.seq)) {
                    continue;
                }
                let ready = match p.target {
                    Target::Master => true,
                    Target::Deck(d) => self.decks[d.index()].can_apply(&p.op, &self.ctx),
                };
                if ready {
                    best = Some((i, p.time, p.seq));
                }
            }
            let Some((i, _, _)) = best else { break };
            let Some(p) = self.pending[i].take() else {
                break;
            };
            self.pending_len -= 1;
            match (p.target, p.op) {
                (Target::Master, Op::Volume { linear }) => {
                    self.master.set_target(linear, self.ramp_len)
                }
                (Target::Deck(d), op) => self.decks[d.index()].apply(op, t0, &mut self.ctx),
                // The control side only sends volume to the master.
                (Target::Master, _) => {}
            }
        }
    }

    fn next_time_after(&self, t0: SampleTime) -> Option<SampleTime> {
        self.pending
            .iter()
            .flatten()
            .map(|p| p.time)
            .filter(|&t| t > t0)
            .min()
    }

    fn mix(&mut self, out: &mut [f32], n: usize, ch: usize, t0: SampleTime) {
        let Self {
            decks,
            ctx,
            deck_buf,
            mix_buf,
            master,
            ..
        } = self;
        let mix = &mut mix_buf[..n * 2];
        mix.fill(0.0);
        for d in decks.iter_mut() {
            d.render(deck_buf, n, t0, ctx);
            for (m, s) in mix.iter_mut().zip(deck_buf[..n * 2].iter()) {
                *m += *s;
            }
        }
        for (frame, lr) in out.chunks_exact_mut(ch).zip(mix.as_chunks::<2>().0) {
            let g = master.next();
            let (l, r) = (lr[0] * g, lr[1] * g);
            if ch == 1 {
                frame[0] = 0.5 * (l + r);
            } else {
                frame[0] = l;
                frame[1] = r;
                frame[2..].fill(0.0);
            }
        }
    }
}
