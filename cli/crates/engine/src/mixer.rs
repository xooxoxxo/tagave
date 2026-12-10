//! The render callback: applies stamped commands on their exact frame, runs
//! both decks, sums them and applies the master volume.
//!
//! Commands move from the ring into a fixed table of `PENDING` (256) slots
//! that holds them until their frame. When the table is full, later commands
//! stay in the ring (1024 more) until slots free up; when the ring is full
//! too, `Engine::send` returns `EngineError::CommandQueueFull`. Commands far in
//! the future therefore occupy slots: keep stamps near the present.
//!
//! Order: due commands apply in (time, send order), except that a `Load`
//! holds back every later-sent command for its deck until it applies (it can
//! wait a block when the drop queue is full), so a `Start` or `Seek` meant for
//! the new source never lands on the old one.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};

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
    /// The output came back at another rate: unload both decks.
    pub reset: AtomicBool,
}

struct Pending {
    time: SampleTime,
    seq: u64,
    target: Target,
    op: Op,
    lost: u32,
}

/// True when loss count `stamp` comes before `seen`, with wraparound: a
/// command stamped with a newer count than the callback has read was sent
/// after that loss and is kept.
fn older(stamp: u32, seen: u32) -> bool {
    (seen.wrapping_sub(stamp) as i32) > 0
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
    /// The output-loss count already handled.
    seen_lost: u32,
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
            seen_lost: 0,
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
            self.ctx.rate = rate;
            for d in &mut self.decks {
                d.set_ramp_len(self.ramp_len);
            }
        }
        if self.shared.reset.swap(false, Ordering::AcqRel) {
            for d in &mut self.decks {
                d.hard_unload(&mut self.ctx);
            }
        }
        // Drain before reading the loss count: a command stamped with a
        // count this block has not read yet was sent after that loss and
        // must survive it.
        self.drain();
        let lost = self.flags.lost_count.load(Ordering::Acquire);
        if lost != self.seen_lost {
            self.seen_lost = lost;
            self.output_lost();
        }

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
            if older(msg.lost, self.seen_lost) && msg.op.starts_sound() {
                // Sent before an output loss: dropped (no heap in these ops).
                continue;
            }
            if matches!(msg.op, Op::Cancel) {
                self.cancel(msg.target);
                continue;
            }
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
                    lost: msg.lost,
                });
                self.seq += 1;
                self.pending_len += 1;
            }
        }
    }

    /// Drops the starts and fades that wait for `target` (no heap in these
    /// ops). All that were sent before the cancel have left the ring.
    fn cancel(&mut self, target: Target) {
        for slot in self.pending.iter_mut() {
            if slot
                .as_ref()
                .is_some_and(|p| p.target == target && p.op.starts_sound())
            {
                *slot = None;
                self.pending_len -= 1;
            }
        }
    }

    /// The output failed: pause every deck at once and drop the starts and
    /// fades queued before the failure. Seeks, stops, loads, levels and rates
    /// stay: they start no sound, and a dropped seek would leave the deck on a
    /// generation the feeder has already left.
    fn output_lost(&mut self) {
        for d in &mut self.decks {
            d.hard_pause(&mut self.ctx);
        }
        for slot in self.pending.iter_mut() {
            if slot
                .as_ref()
                .is_some_and(|p| older(p.lost, self.seen_lost) && p.op.starts_sound())
            {
                *slot = None;
                self.pending_len -= 1;
            }
        }
    }

    /// Applies every command due at or before `t0`, in (time, send order).
    /// A pending `Load` holds back later-sent commands for its deck.
    fn apply_due(&mut self, t0: SampleTime) {
        loop {
            let mut first_load = [u64::MAX; 2];
            for p in self.pending.iter().flatten() {
                if let (Target::Deck(d), Op::Load { .. }) = (p.target, &p.op) {
                    first_load[d.index()] = first_load[d.index()].min(p.seq);
                }
            }
            let mut best: Option<(usize, SampleTime, u64)> = None;
            for (i, slot) in self.pending.iter().enumerate() {
                let Some(p) = slot else { continue };
                if p.time > t0 || best.is_some_and(|(_, t, s)| (t, s) <= (p.time, p.seq)) {
                    continue;
                }
                let ready = match p.target {
                    Target::Master => true,
                    Target::Deck(d) => {
                        p.seq <= first_load[d.index()]
                            && self.decks[d.index()].can_apply(&p.op, &self.ctx)
                    }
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

#[cfg(test)]
mod tests {
    use rtrb::{Producer, RingBuffer};

    use super::*;
    use crate::deck::{DeckSource, LoadedSource, SourceFeeder};

    const RATE: u32 = 48_000;

    /// A renderer whose drop queue holds one source and is emptied only by
    /// the test.
    fn renderer() -> (Renderer, Producer<Msg>, Consumer<LoadedSource>) {
        let shared = Arc::new(Shared::default());
        shared.rate.store(RATE, Ordering::Release);
        shared.channels.store(2, Ordering::Release);
        let (cmd_tx, cmd_rx) = RingBuffer::new(64);
        let (ev_tx, _ev_rx) = RingBuffer::new(64);
        let (drop_tx, drop_rx) = RingBuffer::new(1);
        let ctx = Ctx {
            events: ev_tx,
            drop: drop_tx,
            rate: 0,
        };
        let flags = Arc::new(ErrorFlags::default());
        (Renderer::new(shared, flags, cmd_rx, ctx), cmd_tx, drop_rx)
    }

    fn dc(level: f32) -> (LoadedSource, SourceFeeder) {
        let (src, mut feeder) = DeckSource::new(8192, None);
        feeder.write(&[level; 8192 * 2]);
        (LoadedSource::new(src, RATE), feeder)
    }

    fn send(tx: &mut Producer<Msg>, op: Op) {
        let msg = Msg {
            at: At::Now,
            target: Target::Deck(DeckId::A),
            op,
            lost: 0,
        };
        assert!(tx.push(msg).is_ok());
    }

    fn render(r: &mut Renderer, frames: usize) -> Vec<f32> {
        let mut buf = vec![0.0; frames * 2];
        r.render(&mut buf);
        buf
    }

    fn fill_drop_queue(r: &mut Renderer) {
        let (filler, _) = dc(0.0);
        assert!(r.ctx.drop.push(filler).is_ok());
    }

    #[test]
    fn loss_stamps_compare_with_wraparound() {
        assert!(older(0, 1));
        assert!(!older(1, 1));
        assert!(!older(2, 1), "sent after a loss not yet read");
        assert!(older(u32::MAX, 0), "wrapped");
        assert!(!older(0, u32::MAX), "newer across the wrap");
    }

    #[test]
    fn start_stamped_after_an_unread_loss_survives_it() {
        // The window the old order had: the callback read loss count 0, then
        // the output failed (count 1) and the control side stamped a start
        // with count 1, all before the drain. Modelled by leaving the count
        // the callback reads at 0. The start was sent after the loss: keep it.
        let (mut r, mut tx, _drops) = renderer();
        render(&mut r, 64);
        let (s1, _f1) = dc(1.0);
        send(&mut tx, Op::Load { src: s1, epoch: 1 });
        render(&mut r, 64);
        let msg = Msg {
            at: At::Now,
            target: Target::Deck(DeckId::A),
            op: Op::Start { ramp: false },
            lost: 1,
        };
        assert!(tx.push(msg).is_ok());
        let buf = render(&mut r, 512);
        assert!(buf.iter().all(|&s| s == 1.0), "the start was dropped");
    }

    #[test]
    fn deferred_load_holds_back_later_commands() {
        let (mut r, mut tx, mut drops) = renderer();
        render(&mut r, 64);
        let (s1, _f1) = dc(1.0);
        send(&mut tx, Op::Load { src: s1, epoch: 1 });
        render(&mut r, 64);

        // The drop queue is full: the load of s2 waits, and so must the start
        // sent after it, or s1 would play.
        fill_drop_queue(&mut r);
        let (s2, _f2) = dc(0.5);
        send(&mut tx, Op::Load { src: s2, epoch: 2 });
        send(&mut tx, Op::Start { ramp: false });
        let buf = render(&mut r, 512);
        assert!(
            buf.iter().all(|&s| s == 0.0),
            "a start landed on the old source"
        );

        assert!(drops.pop().is_ok());
        let buf = render(&mut r, 512);
        assert!(buf.iter().all(|&s| s == 0.5), "the new source starts");
    }

    #[test]
    fn stop_with_full_drop_queue_retries_the_unload() {
        let (mut r, mut tx, mut drops) = renderer();
        render(&mut r, 64);
        let (s1, f1) = dc(1.0);
        send(&mut tx, Op::Load { src: s1, epoch: 1 });
        send(&mut tx, Op::Start { ramp: false });
        assert!(render(&mut r, 64).iter().all(|&s| s == 1.0));

        fill_drop_queue(&mut r);
        send(&mut tx, Op::Stop);
        let buf = render(&mut r, 1024);
        assert!(buf[960 * 2..].iter().all(|&s| s == 0.0), "ramped out");
        // A start while the unload waits does nothing: the deck is stopped.
        send(&mut tx, Op::Start { ramp: false });
        assert!(render(&mut r, 512).iter().all(|&s| s == 0.0));
        assert!(!f1.is_abandoned(), "kept while the queue is full");

        drop(drops.pop());
        render(&mut r, 64);
        drop(drops.pop());
        assert!(f1.is_abandoned(), "unloaded on a later block");
    }
}
