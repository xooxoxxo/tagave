//! Decks and the sources that feed them.
//!
//! # Sources and seek generations
//!
//! A [`DeckSource`] is the callback's half of two lock-free rings that a
//! non-real-time feeder (the decode thread of [`decode`](crate::decode)) fills through
//! its [`SourceFeeder`]:
//!
//! - a sample ring of interleaved stereo `f32` frames at the output rate, and
//! - a small mark ring of `(generation, start_frame, frames, end)` records.
//!
//! Every run of samples the feeder writes is announced by one mark, pushed
//! *before* the samples: "the next `frames` frames in the sample ring are
//! source frames `start_frame..` of seek generation `generation`". A mark
//! with `end: true` and no frames says the stream of that generation is over.
//! Because marks and samples are FIFO in the same order, the deck always
//! knows which generation and source frame the head of the sample ring is.
//!
//! Seeking:
//!
//! 1. The control side calls [`SeekControl::seek`], which bumps the source's
//!    generation and records the target frame, and queues `Seek { generation }`
//!    for the callback.
//! 2. The feeder calls [`SourceFeeder::poll_seek`] before each write; on a
//!    new generation it repositions its decoder and tags everything it writes
//!    from then on with that generation. It never flushes the ring: frames
//!    already written stay there (they are the read-ahead).
//! 3. Until the stamped seek time the deck keeps playing the old generation.
//!    Frames of a newer generation at the head are not played early: the deck
//!    treats them as "no data yet".
//! 4. At the seek time the deck ramps out over 10 ms, then accepts only the
//!    new generation: it discards older frames (an O(1) ring commit per run)
//!    and outputs silence until the first mark of the new generation reaches
//!    the head. That mark is the acknowledgement: the deck sends
//!    [`EngineEvent::SeekDone`], takes the mark's `start_frame` as its
//!    position, and ramps in. Stale frames can never reach the output.
//!
//! When the feeder cannot seek, it ends the new generation with a failed end
//! mark ([`SourceFeeder::fail_seek`]): the deck sends
//! [`EngineEvent::SeekFailed`] instead of `SeekDone`, then `Ended`.
//!
//! A seek stamped far in the future stalls the deck once the old read-ahead
//! runs out (the feeder has already moved on); stamp seeks at or near the
//! time they are sent.
//!
//! Two seeks in quick succession (generations N+1 and N+2) wait for the
//! later one: the feeder may skip N+1 entirely, so after the first seek
//! applies the deck stays silent (N+2 frames count as "not yet") until the
//! second `Seek` applies too. Stamp both at the same time, or only send the
//! last one.
//!
//! A seek carries the load epoch it was issued under. If the deck's source
//! was replaced before the seek applies, the seek is dropped. A seek sent
//! after a `Load` always applies after that load.
//!
//! In stretch mode the stretcher is reset when the deck switches generation,
//! so no audio from before the seek is left in it.
//!
//! # Direct and stretch mode
//!
//! At a ratio of exactly 1.0 a deck is in direct mode: it reads the source
//! with no latency, so a stamped command lands on its exact frame. Any other
//! ratio puts it in stretch mode, which runs the source through [`Stretch`].
//!
//! The stretcher is pre-rolled, never left to play late: when stretch mode
//! starts (a ratio change, a seek, a load, an underrun), the deck takes
//! [`Stretch::preroll_frames`] frames from the read head and primes the
//! stretcher with them, so its next output frame is the read head. Those
//! frames are inside the stretcher but not heard yet; the deck keeps every
//! frame it took in a history ring, and tracks the audible source frame
//! (`heard`) apart from the read head.
//!
//! - Positions in stretch mode report the audible frame.
//! - Entering stretch mode while playing keeps playing direct until the ring
//!   holds a pre-roll's worth, then crossfades (`FADE` frames) into the
//!   stretched output.
//! - Ratio changes inside stretch mode apply at once.
//! - Back to 1.0 while playing crossfades into direct output, which then
//!   replays the history from the audible frame before reading the ring, so
//!   no frame is skipped or played twice.
//! - When the source ends in stretch mode, the deck feeds the stretcher
//!   `input_latency` frames of silence and then flushes it, and sends
//!   `Ended` when the audible frame reaches the end.
//!
//! # Real-time rules
//!
//! The callback side never allocates or frees: the stretcher and its input
//! buffer are created when the source is loaded (`LoadedSource::new`, on
//! the control thread), and a replaced or stopped source leaves on the drop
//! queue, which a normal thread empties.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use rtrb::{Consumer, Producer, PushError, RingBuffer};

use crate::command::{DeckId, Op};
use crate::events::EngineEvent;
use crate::ramp::{Fade, TransportRamp};
use crate::stretch::Stretch;
use crate::time::SampleTime;

/// The callback renders in passes of at most this many frames.
pub(crate) const MAX_CHUNK: usize = 1024;
pub(crate) const MIN_RATIO: f64 = 0.25;
pub(crate) const MAX_RATIO: f64 = 4.0;
/// Input frames the stretcher may need for one pass at the highest ratio.
const STRETCH_IN_FRAMES: usize = MAX_CHUNK * 4 + 1;
/// Marks a source can hold: one per feeder write, plus the end mark.
const MARKS: usize = 1024;
/// Event-ring slots kept free of position events for the events that matter.
const POSITION_HEADROOM: usize = 64;

#[derive(Clone, Copy, Debug)]
pub(crate) struct Mark {
    generation: u64,
    start: u64,
    frames: u32,
    end: bool,
    /// The seek to this generation failed (an end mark).
    failed: bool,
}

#[derive(Default)]
struct SeekState {
    generation: u64,
    frame: u64,
    /// Frames written for `generation`.
    written: u64,
    /// The feeder has written all of `generation`.
    ended: bool,
    /// A feeder parked in [`SourceFeeder::wait_for_seek`].
    waiter: Option<std::thread::Thread>,
}

#[derive(Default)]
struct SeekShared {
    /// Never locked by the callback.
    state: Mutex<SeekState>,
    /// Stretcher pre-rolls the deck ran on this source. Allocated with the
    /// source, so the callback only adds to it.
    prerolls: AtomicU64,
}

/// The control handle of a source: lets the control side move the feeder.
/// Cloned out of a [`DeckSource`] before it is loaded.
#[derive(Clone)]
pub struct SeekControl {
    shared: Arc<SeekShared>,
}

impl SeekControl {
    /// Asks the feeder to continue from source frame `frame`; returns the new
    /// generation. The deck still needs `DeckCmd::Seek` (which
    /// `Engine::send` turns into this call) to switch to it.
    pub fn seek(&self, frame: u64) -> u64 {
        let mut s = self.shared.state.lock().unwrap_or_else(|p| p.into_inner());
        s.generation += 1;
        s.frame = frame;
        s.written = 0;
        s.ended = false;
        if let Some(t) = &s.waiter {
            t.unpark();
        }
        s.generation
    }

    /// The newest generation requested.
    pub fn generation(&self) -> u64 {
        self.current().0
    }

    /// The feeder has written all there is of the newest generation, be it
    /// the whole source or less.
    pub fn ended(&self) -> bool {
        let state = &self.shared.state;
        state.lock().unwrap_or_else(|p| p.into_inner()).ended
    }

    /// Frames the feeder has written for the newest generation, played or
    /// not.
    pub fn written(&self) -> u64 {
        let s = self.shared.state.lock().unwrap_or_else(|p| p.into_inner());
        s.written
    }

    /// Stretcher pre-rolls run on this source so far (for tests).
    #[doc(hidden)]
    pub fn prerolls(&self) -> u64 {
        self.shared.prerolls.load(Ordering::Relaxed)
    }

    /// (generation, frame) of the newest seek.
    fn current(&self) -> (u64, u64) {
        let s = self.shared.state.lock().unwrap_or_else(|p| p.into_inner());
        (s.generation, s.frame)
    }

    fn wake(&self) {
        let s = self.shared.state.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(t) = &s.waiter {
            t.unpark();
        }
    }
}

/// What a deck plays: interleaved stereo frames at the output rate, tagged by
/// seek generation (see the module docs).
pub struct DeckSource {
    samples: Consumer<f32>,
    marks: Consumer<Mark>,
    total_frames: Option<u64>,
    control: SeekControl,
}

impl Drop for DeckSource {
    /// Wakes a feeder parked at the end of the stream so it sees it was
    /// dropped. Sources are dropped off the audio thread (the drop queue).
    fn drop(&mut self) {
        self.control.wake();
    }
}

impl DeckSource {
    /// A source with room for `capacity_frames` frames of read-ahead.
    /// `total_frames`, when known, ends playback after that source frame
    /// count; otherwise the feeder ends it with [`SourceFeeder::finish`].
    pub fn new(capacity_frames: usize, total_frames: Option<u64>) -> (DeckSource, SourceFeeder) {
        let (sp, sc) = RingBuffer::new(capacity_frames.max(1) * 2);
        let (mp, mc) = RingBuffer::new(MARKS);
        let control = SeekControl {
            shared: Arc::default(),
        };
        let src = DeckSource {
            samples: sc,
            marks: mc,
            total_frames,
            control: control.clone(),
        };
        let feeder = SourceFeeder {
            samples: sp,
            marks: mp,
            control,
            generation: 0,
            position: 0,
            finished: false,
        };
        (src, feeder)
    }

    pub fn total_frames(&self) -> Option<u64> {
        self.total_frames
    }

    pub fn control(&self) -> SeekControl {
        self.control.clone()
    }

    /// Frames written by the feeder and not yet played (any generation).
    pub fn buffered_frames(&self) -> usize {
        self.samples.slots() / 2
    }
}

/// The feeder's half of a [`DeckSource`]. Lives on a normal thread.
pub struct SourceFeeder {
    samples: Producer<f32>,
    marks: Producer<Mark>,
    control: SeekControl,
    generation: u64,
    position: u64,
    finished: bool,
}

impl SourceFeeder {
    /// Adopts the newest seek, if there is one: returns `(generation, frame)`
    /// and moves [`position`](Self::position) to `frame`. Call before every
    /// write and reposition the decoder when it returns `Some`.
    pub fn poll_seek(&mut self) -> Option<(u64, u64)> {
        let (generation, frame) = self.control.current();
        if generation == self.generation {
            return None;
        }
        self.generation = generation;
        self.position = frame;
        self.finished = false;
        Some((generation, frame))
    }

    /// Parks the calling thread until a seek is requested, the deck drops
    /// the source, or `timeout` passes (whichever is first). For a feeder
    /// with nothing left to write.
    pub fn wait_for_seek(&self, timeout: std::time::Duration) {
        {
            let mut s = self
                .control
                .shared
                .state
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if s.generation != self.generation {
                return;
            }
            s.waiter = Some(std::thread::current());
        }
        if !self.is_abandoned() {
            std::thread::park_timeout(timeout);
        }
        let mut s = self
            .control
            .shared
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        s.waiter = None;
    }

    /// Writes as many whole frames of `interleaved` stereo as fit; returns
    /// the frame count written. They are source frames `position()..` of the
    /// current generation. Writes nothing after `finish` (until a seek).
    pub fn write(&mut self, interleaved: &[f32]) -> usize {
        if self.finished {
            return 0;
        }
        let n = (interleaved.len() / 2)
            .min(self.free_frames())
            .min(u32::MAX as usize);
        if n == 0 {
            return 0;
        }
        let mark = Mark {
            generation: self.generation,
            start: self.position,
            frames: n as u32,
            end: false,
            failed: false,
        };
        if self.marks.push(mark).is_err() {
            return 0;
        }
        // Cannot fail: free_frames() checked the room.
        let _ = self.samples.push_entire_slice(&interleaved[..n * 2]);
        self.position += n as u64;
        let mut s = self
            .control
            .shared
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if s.generation == self.generation {
            s.written += n as u64;
        }
        n
    }

    /// Ends the current generation's stream. Returns false if the mark ring
    /// is full (try again after the deck has read).
    pub fn finish(&mut self) -> bool {
        if self.finished {
            return true;
        }
        let mark = Mark {
            generation: self.generation,
            start: self.position,
            frames: 0,
            end: true,
            failed: false,
        };
        self.finished = self.marks.push(mark).is_ok();
        self.tell_ended();
        self.finished
    }

    /// Ends the stream because the seek to the current generation failed:
    /// the deck sends [`EngineEvent::SeekFailed`], then `Ended`. False while
    /// the mark ring is full; call it again.
    pub fn fail_seek(&mut self) -> bool {
        if self.finished {
            return true;
        }
        let mark = Mark {
            generation: self.generation,
            start: self.position,
            frames: 0,
            end: true,
            failed: true,
        };
        self.finished = self.marks.push(mark).is_ok();
        self.tell_ended();
        self.finished
    }

    fn tell_ended(&self) {
        let state = &self.control.shared.state;
        let mut s = state.lock().unwrap_or_else(|p| p.into_inner());
        if s.generation == self.generation {
            s.ended = self.finished;
        }
    }

    /// Frames `write` can take now.
    pub fn free_frames(&self) -> usize {
        if self.marks.is_full() {
            0
        } else {
            self.samples.slots() / 2
        }
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    /// The source frame the next write starts at.
    pub fn position(&self) -> u64 {
        self.position
    }

    pub fn is_finished(&self) -> bool {
        self.finished
    }

    /// True once the deck dropped the source (replaced or stopped): stop
    /// decoding.
    pub fn is_abandoned(&self) -> bool {
        self.samples.is_abandoned()
    }
}

/// A source prepared for a deck on the control thread: the stretcher and its
/// buffer are allocated here, never in the callback.
pub(crate) struct LoadedSource {
    src: DeckSource,
    /// The output rate it was prepared for.
    rate: u32,
    stretch: Stretch,
    stretch_in: Box<[f32]>,
    /// Pre-roll input, `preroll_frames(MAX_RATIO)` frames.
    pre: Box<[f32]>,
    /// The flushed tail, `output_latency` frames.
    tail: Box<[f32]>,
    hist: History,
}

impl LoadedSource {
    pub fn new(src: DeckSource, rate: u32) -> Self {
        let stretch = Stretch::new(rate);
        let pre = stretch.preroll_frames(MAX_RATIO);
        let tail = stretch.output_latency();
        Self {
            src,
            rate,
            stretch,
            stretch_in: vec![0.0; STRETCH_IN_FRAMES * 2].into_boxed_slice(),
            pre: vec![0.0; pre * 2].into_boxed_slice(),
            tail: vec![0.0; tail * 2].into_boxed_slice(),
            hist: History::new(pre + STRETCH_IN_FRAMES + MAX_CHUNK),
        }
    }
}

/// The last frames taken from the ring, oldest overwritten first. The newest
/// frame is the one just before the reader's position.
struct History {
    buf: Box<[f32]>,
    /// Next frame to write.
    w: usize,
    /// Frames stored (at most the capacity).
    len: usize,
}

impl History {
    fn new(frames: usize) -> Self {
        Self {
            buf: vec![0.0; frames * 2].into_boxed_slice(),
            w: 0,
            len: 0,
        }
    }

    fn cap(&self) -> usize {
        self.buf.len() / 2
    }

    fn clear(&mut self) {
        self.len = 0;
    }

    fn push(&mut self, frames: &[f32]) {
        let cap = self.cap();
        for f in frames.as_chunks::<2>().0 {
            self.buf[self.w * 2] = f[0];
            self.buf[self.w * 2 + 1] = f[1];
            self.w = (self.w + 1) % cap;
        }
        self.len = (self.len + frames.len() / 2).min(cap);
    }

    /// The frame `back` frames before the newest's successor (1 = newest).
    fn frame(&self, back: usize) -> Option<[f32; 2]> {
        if back == 0 || back > self.len {
            return None;
        }
        let cap = self.cap();
        let i = (self.w + cap - back) % cap;
        Some([self.buf[i * 2], self.buf[i * 2 + 1]])
    }

    /// Copies `n` frames starting `back` frames before the end into `dst`.
    fn copy(&self, back: usize, dst: &mut [f32], n: usize) {
        for k in 0..n {
            let f = self.frame(back - k).unwrap_or([0.0; 2]);
            dst[k * 2] = f[0];
            dst[k * 2 + 1] = f[1];
        }
    }
}

/// Shared by every deck in one render pass.
pub(crate) struct Ctx {
    pub events: Producer<EngineEvent>,
    pub drop: Producer<LoadedSource>,
    /// The current output rate.
    pub rate: u32,
}

impl Ctx {
    #[inline]
    pub fn emit(&mut self, event: EngineEvent) {
        // A full ring drops the event; the callback never waits.
        let _ = self.events.push(event);
    }
}

enum Head {
    /// A run of the current generation (its samples may still be on the way).
    Data,
    /// The current generation's stream ended.
    End,
    /// Nothing playable yet.
    Dry,
}

/// Follows the mark ring: which generation and frame the sample head is.
struct Reader {
    /// The generation the deck plays.
    generation: u64,
    /// The first mark of `generation` has arrived.
    acked: bool,
    run_generation: u64,
    run_left: u32,
    /// The source frame of the next sample to read.
    position: u64,
    at_end: bool,
}

impl Reader {
    fn new() -> Self {
        Self {
            generation: 0,
            acked: true,
            run_generation: 0,
            run_left: 0,
            position: 0,
            at_end: false,
        }
    }

    fn begin(&mut self, generation: u64) {
        self.generation = generation;
        self.acked = false;
        self.at_end = false;
    }

    /// Discards stale runs and reports what is at the head.
    fn settle(&mut self, src: &mut DeckSource, ctx: &mut Ctx, deck: DeckId) -> Head {
        loop {
            if self.run_left > 0 {
                if self.run_generation < self.generation {
                    let k = (src.samples.slots() / 2).min(self.run_left as usize);
                    if k > 0
                        && let Ok(chunk) = src.samples.read_chunk(k * 2)
                    {
                        chunk.commit_all();
                    }
                    self.run_left -= k as u32;
                    if self.run_left > 0 {
                        return Head::Dry;
                    }
                    continue;
                }
                return Head::Data;
            }
            if self.at_end {
                return Head::End;
            }
            let mark = match src.marks.peek() {
                Ok(m) => *m,
                Err(_) => return Head::Dry,
            };
            if mark.generation > self.generation {
                // Written ahead of a seek this deck has not reached yet.
                return Head::Dry;
            }
            let _ = src.marks.pop();
            if mark.generation == self.generation {
                if !self.acked {
                    self.acked = true;
                    let generation = self.generation;
                    ctx.emit(if mark.failed {
                        EngineEvent::SeekFailed { deck, generation }
                    } else {
                        EngineEvent::SeekDone { deck, generation }
                    });
                }
                self.position = mark.start;
                if mark.end {
                    self.at_end = true;
                    return Head::End;
                }
            } else if mark.end {
                continue;
            }
            self.run_generation = mark.generation;
            self.run_left = mark.frames;
        }
    }

    /// Reads up to `frames` frames of the current generation into `dst`.
    /// Returns the frames read and whether the source has ended.
    fn read(
        &mut self,
        src: &mut DeckSource,
        dst: &mut [f32],
        frames: usize,
        ctx: &mut Ctx,
        deck: DeckId,
    ) -> (usize, bool) {
        let total = src.total_frames;
        let mut got = 0;
        while got < frames {
            match self.settle(src, ctx, deck) {
                Head::Dry => break,
                Head::End => return (got, true),
                Head::Data => {
                    let mut k = (frames - got)
                        .min(self.run_left as usize)
                        .min(src.samples.slots() / 2);
                    if let Some(t) = total {
                        k = k.min(t.saturating_sub(self.position) as usize);
                    }
                    if k == 0 {
                        break;
                    }
                    if let Ok(chunk) = src.samples.read_chunk(k * 2) {
                        let (a, b) = chunk.as_slices();
                        let at = got * 2;
                        dst[at..at + a.len()].copy_from_slice(a);
                        dst[at + a.len()..at + a.len() + b.len()].copy_from_slice(b);
                        chunk.commit_all();
                    }
                    self.run_left -= k as u32;
                    self.position += k as u64;
                    got += k;
                }
            }
        }
        let end = self.acked && total.is_some_and(|t| self.position >= t);
        (got, end)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Then {
    Play,
    Pause,
    Stop,
}

/// What to do when the current ramp-out reaches silence.
#[derive(Clone, Copy)]
struct AfterOut {
    seek: Option<u64>,
    ratio: Option<f64>,
    then: Then,
}

/// Crossfade length between direct and stretched output, in frames.
const FADE: usize = 256;

/// How the deck reads its source: direct, or through the pre-rolled
/// stretcher (see the module docs).
#[derive(Default)]
struct Flow {
    /// In stretch mode (the ratio is not 1.0, or a fade back to direct runs).
    stretching: bool,
    /// The stretcher holds a pre-roll: its next output is `heard`.
    primed: bool,
    /// Play direct while waiting to prime (the deck was audible in direct
    /// mode when the ratio changed); crossfade in once primed.
    bridge: bool,
    frac: f64,
    /// The source frame the next stretched output frame plays.
    heard: f64,
    /// Frames of history to play before reading the ring again.
    replay: usize,
    /// The source ended at this frame; the stretcher's tail is playing.
    end_at: Option<u64>,
    /// Silence still to feed before the flush.
    zeros_left: usize,
    flushed: bool,
    tail_pos: usize,
    /// The stretcher ran dry and rewound: an underrun until it primes
    /// again, which needs new frames in the ring (the history alone would
    /// only replay what was just taken).
    refill: bool,
    /// Crossfade frames left, and its direction.
    fade_left: usize,
    fade_to_direct: bool,
}

impl Flow {
    /// Back to an empty state for a new position: stretch mode if `ratio`
    /// asks for it, unprimed.
    fn restart(&mut self, ratio: f64) {
        *self = Flow {
            stretching: ratio != 1.0,
            ..Flow::default()
        };
    }

    /// The source frame the listener hears next.
    fn position(&self, reader: &Reader) -> u64 {
        if self.stretching && self.primed {
            self.heard.round().max(0.0) as u64
        } else {
            reader.position.saturating_sub(self.replay as u64)
        }
    }
}

/// One deck as the callback owns it. Chain: direct or pre-rolled stretch →
/// level → fade gain → transport ramp.
pub(crate) struct Deck {
    id: DeckId,
    src: Option<LoadedSource>,
    reader: Reader,
    playing: bool,
    transport: TransportRamp,
    after: Option<AfterOut>,
    level: f32,
    fade: Fade,
    ratio: f64,
    flow: Flow,
    /// Inside a dry spell that was reported.
    underrun: bool,
    /// Ramp in when data next arrives (after a seek or an underrun).
    gap: bool,
    last_position: Option<SampleTime>,
    /// The engine's load counter for the current source.
    epoch: u64,
    /// A stop or a rate change wants the source gone but the drop queue was
    /// full: retried every block, silent meanwhile.
    unload_pending: bool,
}

impl Deck {
    pub fn new(id: DeckId, ramp_len: u32) -> Self {
        Self {
            id,
            src: None,
            reader: Reader::new(),
            playing: false,
            transport: TransportRamp::new(ramp_len),
            after: None,
            level: 1.0,
            fade: Fade::new(1.0),
            ratio: 1.0,
            flow: Flow::default(),
            underrun: false,
            gap: false,
            last_position: None,
            epoch: 0,
            unload_pending: false,
        }
    }

    pub fn set_ramp_len(&mut self, len: u32) {
        self.transport.set_len(len);
    }

    /// False for a load while the drop queue is full (it may have to free the
    /// old source, or the new one if it was built for another rate); the
    /// mixer retries it next block.
    pub fn can_apply(&self, op: &Op, ctx: &Ctx) -> bool {
        match op {
            Op::Load { .. } => ctx.drop.slots() > 0,
            _ => true,
        }
    }

    pub fn apply(&mut self, op: Op, t: SampleTime, ctx: &mut Ctx) {
        match op {
            Op::Start { ramp } => self.start(ramp, t, ctx),
            Op::Pause => self.ramp_out(Some(Then::Pause), None, None, ctx),
            Op::Stop => self.ramp_out(Some(Then::Stop), None, None, ctx),
            Op::Seek { generation, epoch } => {
                if epoch == self.epoch && self.src.is_some() && !self.unload_pending {
                    self.ramp_out(None, Some(generation), None, ctx);
                }
            }
            Op::Level { gain } => self.level = gain,
            Op::Fade { to, frames, curve } => self.fade.start(to, frames, curve),
            Op::Rate { ratio } => self.rate(ratio, ctx),
            Op::Load { src, epoch } => self.load(src, epoch, ctx),
            // Never reach a deck.
            Op::Volume { .. } | Op::Cancel => {}
        }
    }

    fn start(&mut self, ramp: bool, t: SampleTime, ctx: &mut Ctx) {
        if self.src.is_none() || self.unload_pending {
            return;
        }
        if let Some(after) = &mut self.after {
            // Started again while ramping out: keep playing.
            after.then = Then::Play;
            if after.seek.is_none() && after.ratio.is_none() {
                self.after = None;
                self.transport.rise();
            }
            return;
        }
        if self.playing {
            return;
        }
        self.playing = true;
        if ramp {
            self.transport.set_silent();
            self.transport.rise();
        } else {
            self.transport.set_full();
        }
        self.underrun = false;
        self.gap = false;
        self.last_position = None;
        ctx.emit(EngineEvent::Started {
            deck: self.id,
            at: t,
        });
    }

    fn ramp_out(
        &mut self,
        then: Option<Then>,
        seek: Option<u64>,
        ratio: Option<f64>,
        ctx: &mut Ctx,
    ) {
        if !self.playing {
            if let Some(r) = ratio {
                self.set_ratio(r);
            }
            if let Some(g) = seek {
                self.begin_seek(g);
            }
            if then == Some(Then::Stop) {
                self.unload(ctx);
            }
            return;
        }
        match &mut self.after {
            Some(after) => {
                after.seek = seek.or(after.seek);
                after.ratio = ratio.or(after.ratio);
                if let Some(then) = then {
                    after.then = then;
                }
            }
            None => {
                self.after = Some(AfterOut {
                    seek,
                    ratio,
                    then: then.unwrap_or(Then::Play),
                });
                self.transport.fall();
            }
        }
    }

    fn rate(&mut self, ratio: f64, ctx: &mut Ctx) {
        if !ratio.is_finite() {
            return;
        }
        let ratio = ratio.clamp(MIN_RATIO, MAX_RATIO);
        if self.after.is_some() {
            // A ratio for a ramp already running waits for its end.
            self.ramp_out(None, None, Some(ratio), ctx);
        } else if self.playing {
            self.ratio = ratio;
            let f = &mut self.flow;
            if ratio != 1.0 {
                if !f.stretching {
                    // Keep playing direct until the pre-roll is ready.
                    f.stretching = true;
                    f.primed = false;
                    f.bridge = true;
                } else if f.fade_to_direct {
                    // Turn the fade around from its current weight.
                    f.fade_left = FADE - f.fade_left;
                    f.fade_to_direct = false;
                }
            } else if f.stretching {
                if f.primed {
                    if !f.fade_to_direct {
                        // From the weight of a fade in still running (0
                        // left: fully stretched, a whole fade back).
                        f.fade_left = FADE - f.fade_left;
                        f.fade_to_direct = true;
                    }
                } else {
                    f.stretching = false;
                    f.bridge = false;
                    f.refill = false;
                }
            }
        } else {
            self.set_ratio(ratio);
        }
    }

    /// Sets the ratio at a silent moment, choosing the mode: direct at
    /// exactly 1.0, stretch otherwise.
    fn set_ratio(&mut self, ratio: f64) {
        self.ratio = ratio;
        let f = &mut self.flow;
        if f.stretching && f.primed && ratio == 1.0 {
            to_direct(f, &self.reader, self.src.as_mut());
        } else if f.stretching != (ratio != 1.0) {
            f.stretching = ratio != 1.0;
            f.primed = false;
            f.bridge = false;
            f.refill = false;
        }
        f.fade_left = 0;
        f.fade_to_direct = false;
    }

    /// Switches the reader to seek `generation`. The stretcher holds input
    /// from before the seek, so it starts over; at 1.0 the deck goes back to
    /// direct mode.
    fn begin_seek(&mut self, generation: u64) {
        self.reader.begin(generation);
        self.flow.restart(self.ratio);
        if let Some(src) = self.src.as_mut() {
            src.stretch.reset();
            src.hist.clear();
        }
    }

    fn load(&mut self, src: LoadedSource, epoch: u64, ctx: &mut Ctx) {
        if src.rate != ctx.rate {
            // Prepared before the output changed rate: never play it.
            // Cannot fail: can_apply saw a free slot and only this thread pushes.
            let _ = ctx.drop.push(src);
            return;
        }
        self.unload(ctx);
        self.src = Some(src);
        self.epoch = epoch;
        self.unload_pending = false;
        self.reader = Reader::new();
        self.playing = false;
        self.transport.set_silent();
        self.after = None;
        self.underrun = false;
        self.gap = false;
        self.flow.restart(self.ratio);
        self.last_position = None;
    }

    /// Moves the source to the drop queue. If the queue is full, keeps it
    /// silent and retries every block.
    fn unload(&mut self, ctx: &mut Ctx) {
        self.unload_pending = false;
        if let Some(old) = self.src.take()
            && let Err(PushError::Full(old)) = ctx.drop.push(old)
        {
            self.src = Some(old);
            self.unload_pending = true;
        }
    }

    /// Pauses at once and unloads (the output rate changed).
    pub fn hard_unload(&mut self, ctx: &mut Ctx) {
        self.hard_pause(ctx);
        self.unload(ctx);
    }

    fn finish_ramp_out(&mut self, ctx: &mut Ctx) {
        let Some(after) = self.after.take() else {
            return;
        };
        if let Some(r) = after.ratio {
            self.set_ratio(r);
        }
        if let Some(g) = after.seek {
            self.begin_seek(g);
        }
        self.transport.set_silent();
        match after.then {
            Then::Play if after.seek.is_some() => self.gap = true,
            Then::Play => self.transport.rise(),
            Then::Pause => self.playing = false,
            Then::Stop => {
                self.playing = false;
                self.unload(ctx);
            }
        }
    }

    /// Pauses at once, without a ramp (the output is gone). Pending seeks and
    /// rate changes still apply so the feeder and deck agree.
    pub fn hard_pause(&mut self, ctx: &mut Ctx) {
        if let Some(after) = &mut self.after {
            after.then = if after.then == Then::Stop {
                Then::Stop
            } else {
                Then::Pause
            };
        }
        self.finish_ramp_out(ctx);
        self.playing = false;
        self.transport.set_silent();
        self.gap = false;
        self.underrun = false;
    }

    /// Renders `n` frames into `out` (stereo, overwritten) starting at engine
    /// time `t0`.
    pub fn render(&mut self, out: &mut [f32], n: usize, t0: SampleTime, ctx: &mut Ctx) {
        let out = &mut out[..n * 2];
        out.fill(0.0);
        if self.unload_pending {
            self.unload(ctx);
        }
        if !self.playing || self.src.is_none() || self.unload_pending {
            if !self.unload_pending
                && let Some(src) = self.src.as_mut()
            {
                // Keep following seeks while paused.
                self.reader.settle(&mut src.src, ctx, self.id);
            }
            for _ in 0..n {
                self.fade.next();
            }
            return;
        }
        let mut i = 0;
        while i < n && self.playing {
            let mut m = n - i;
            if self.after.is_some() {
                let left = self.transport.frames_to_silence() as usize;
                if left == 0 {
                    self.finish_ramp_out(ctx);
                    continue;
                }
                m = m.min(left);
            }
            let Some(src) = self.src.as_mut() else { break };
            let seg = &mut out[i * 2..(i + m) * 2];
            let (got, end, priming) = fill(
                &mut self.flow,
                &mut self.reader,
                src,
                seg,
                m,
                self.ratio,
                ctx,
                self.id,
            );

            if got > 0 {
                if self.gap {
                    self.gap = false;
                    if !self.transport.falling() {
                        self.transport.set_silent();
                        self.transport.rise();
                    }
                }
                self.underrun = false;
            }
            if got < m && !end && priming {
                self.gap = true;
            } else if (got < m || self.flow.refill) && !end && self.reader.acked {
                // `refill`: the stretcher ran dry in this block (its output
                // is still whole) or is waiting for new frames since.
                if !self.underrun {
                    self.underrun = true;
                    ctx.emit(EngineEvent::Underrun { deck: self.id });
                }
                self.gap = true;
            }

            for frame in seg.as_chunks_mut::<2>().0.iter_mut() {
                let g = self.level * self.fade.next() * self.transport.next();
                frame[0] *= g;
                frame[1] *= g;
            }

            if end {
                ctx.emit(EngineEvent::Ended {
                    deck: self.id,
                    at: t0 + (i + got) as u64,
                });
                if let Some(after) = &mut self.after {
                    after.then = if after.then == Then::Stop {
                        Then::Stop
                    } else {
                        Then::Pause
                    };
                    self.finish_ramp_out(ctx);
                }
                self.playing = false;
                self.transport.set_silent();
                i += m;
                break;
            }
            i += m;
        }
        for _ in i..n {
            self.fade.next();
        }
    }

    /// Sends a position event at most every `interval` frames while playing,
    /// and only while the event ring has more than `POSITION_HEADROOM` free
    /// slots, so `Started`, `Ended`, `SeekDone` and `Underrun` always fit.
    pub fn report_position(&mut self, now: SampleTime, interval: u64, ctx: &mut Ctx) {
        if !self.playing || self.src.is_none() {
            self.last_position = None;
            return;
        }
        if ctx.events.slots() <= POSITION_HEADROOM {
            return;
        }
        if self
            .last_position
            .is_none_or(|t| now.saturating_sub(t) >= interval)
        {
            ctx.emit(EngineEvent::Position {
                deck: self.id,
                frame: self.flow.position(&self.reader),
                at: now,
            });
            self.last_position = Some(now);
        }
    }
}

/// Takes `n` frames from the read head: history still to replay first, then
/// the ring (recorded in the history). Returns the frames taken and whether
/// the source has ended.
#[allow(clippy::too_many_arguments)]
fn take(
    reader: &mut Reader,
    src: &mut DeckSource,
    hist: &mut History,
    replay: &mut usize,
    dst: &mut [f32],
    n: usize,
    ctx: &mut Ctx,
    deck: DeckId,
) -> (usize, bool) {
    let r = (*replay).min(n);
    if r > 0 {
        hist.copy(*replay, dst, r);
        *replay -= r;
    }
    if r == n {
        return (n, false);
    }
    let (got, end) = reader.read(src, &mut dst[r * 2..n * 2], n - r, ctx, deck);
    hist.push(&dst[r * 2..(r + got) * 2]);
    (r + got, end)
}

/// Leaves stretch mode at the audible frame: the frames the stretcher held
/// are replayed from the history.
fn to_direct(f: &mut Flow, reader: &Reader, src: Option<&mut LoadedSource>) {
    let heard = f.heard.round().max(0.0) as u64;
    let replay = reader.position.saturating_sub(heard) as usize;
    let end_at = f.end_at;
    *f = Flow::default();
    if let Some(src) = src {
        f.replay = replay.min(src.hist.len);
        src.stretch.reset();
    }
    if let Some(e) = end_at {
        // The ring is spent: what is left is in the history.
        f.replay = f.replay.min(e.saturating_sub(heard) as usize);
    }
}

/// What the ring holds for `reader`'s generation: the playable frames, and
/// whether its end mark is queued. Frames written ahead for a later seek do
/// not count, nor do stale ones still to be discarded.
fn queued(reader: &Reader, src: &mut DeckSource) -> (usize, bool) {
    let g = reader.generation;
    let (mut current, mut stale, mut end) = (0, 0, false);
    let mut add = |generation: u64, frames: u32| {
        if generation == g {
            current += frames as usize;
        } else if generation < g {
            stale += frames as usize;
        }
    };
    add(reader.run_generation, reader.run_left);
    let k = src.marks.slots();
    if let Ok(chunk) = src.marks.read_chunk(k) {
        // Dropped without commit: nothing is consumed.
        let (a, b) = chunk.as_slices();
        for m in a.iter().chain(b) {
            add(m.generation, m.frames);
            end |= m.end && m.generation == g;
        }
    }
    // A mark goes in before its samples: count only what has arrived.
    let arrived = (src.samples.slots() / 2).saturating_sub(stale);
    (current.min(arrived), end)
}

/// True when a pre-roll's worth of frames can be taken now: the history to
/// replay plus the ring hold it, or the source ends before it. After a dry
/// rewind (`refill`) the ring must hold new frames: the rest of the
/// pre-roll beyond the history, plus a block's input.
fn can_prime(f: &Flow, reader: &Reader, src: &mut DeckSource, frames: usize) -> bool {
    let (ring, end) = queued(reader, src);
    let mut want = frames.saturating_sub(f.replay);
    if f.refill {
        // Also a block's input beyond the pre-roll, so a trickling feeder
        // does not pre-roll, run dry and rewind every block; but never more
        // than a small ring can reach.
        let half = src.samples.buffer().capacity() / 4;
        want = (want + STRETCH_IN_FRAMES).min(half.max(want)).max(1);
    }
    let ends = |t: u64| t.saturating_sub(reader.position) as usize <= ring;
    ring >= want || end || reader.at_end || src.total_frames.is_some_and(ends)
}

/// Renders `m` frames of the deck's source into `seg`. Returns the frames
/// rendered, whether the source ended, and whether the deck is waiting to
/// prime the stretcher (silent, not an underrun).
#[allow(clippy::too_many_arguments)]
fn fill(
    f: &mut Flow,
    reader: &mut Reader,
    src: &mut LoadedSource,
    seg: &mut [f32],
    m: usize,
    ratio: f64,
    ctx: &mut Ctx,
    deck: DeckId,
) -> (usize, bool, bool) {
    if f.stretching && !f.primed {
        // Settle first so a pending seek's mark is taken before measuring.
        if matches!(reader.settle(&mut src.src, ctx, deck), Head::Dry) && !reader.acked {
            return (0, false, f.bridge);
        }
        let d = src.stretch.preroll_frames(ratio).min(src.pre.len() / 2);
        if can_prime(f, reader, &mut src.src, d) {
            f.heard = (reader.position - f.replay as u64) as f64;
            let pre = &mut src.pre[..d * 2];
            let (got, end) = take(
                reader,
                &mut src.src,
                &mut src.hist,
                &mut f.replay,
                pre,
                d,
                ctx,
                deck,
            );
            pre[got * 2..].fill(0.0);
            src.stretch.preroll(pre, ratio);
            src.src
                .control
                .shared
                .prerolls
                .fetch_add(1, Ordering::Relaxed);
            f.primed = true;
            f.refill = false;
            f.frac = 0.0;
            if end {
                start_tail(f, reader, src, d - got);
            }
            if f.bridge {
                f.bridge = false;
                f.fade_left = FADE;
                f.fade_to_direct = false;
            }
        } else if !f.bridge {
            // Waiting for the first pre-roll is not an underrun; waiting for
            // new frames after the stretcher ran dry is.
            return (0, false, !f.refill);
        }
    }
    if !f.stretching || !f.primed {
        let (got, end) = take(
            reader,
            &mut src.src,
            &mut src.hist,
            &mut f.replay,
            seg,
            m,
            ctx,
            deck,
        );
        return (got, end, false);
    }
    let first = f.heard;
    let (got, end) = stretched(f, reader, src, seg, m, ratio, ctx, deck);
    if f.fade_left > 0 || f.fade_to_direct {
        crossfade(f, reader, src, seg, got, first, ratio);
    }
    if f.fade_to_direct && f.fade_left == 0 && !end {
        to_direct(f, reader, Some(src));
    }
    (got, end, false)
}

/// The source ended in stretch mode: feed silence for the input latency
/// (minus `zeros` already fed), then flush.
fn start_tail(f: &mut Flow, reader: &Reader, src: &LoadedSource, zeros: usize) {
    f.end_at = Some(reader.position);
    f.zeros_left = src.stretch.input_latency().saturating_sub(zeros);
    f.flushed = false;
    f.tail_pos = 0;
}

/// Stretches `m` output frames from the read head at `ratio`.
#[allow(clippy::too_many_arguments)]
fn stretched(
    f: &mut Flow,
    reader: &mut Reader,
    src: &mut LoadedSource,
    seg: &mut [f32],
    m: usize,
    ratio: f64,
    ctx: &mut Ctx,
    deck: DeckId,
) -> (usize, bool) {
    let heard0 = f.heard;
    if f.end_at.is_none() {
        let want = f.frac + m as f64 * ratio;
        let need = (want.floor() as usize).min(STRETCH_IN_FRAMES);
        f.frac = (want - need as f64).clamp(0.0, 1.0);
        let input = &mut src.stretch_in[..need * 2];
        let (got, end) = take(
            reader,
            &mut src.src,
            &mut src.hist,
            &mut f.replay,
            input,
            need,
            ctx,
            deck,
        );
        input[got * 2..].fill(0.0);
        src.stretch.process(input, seg);
        f.heard += m as f64 * ratio;
        if end {
            start_tail(f, reader, src, need - got);
        } else if got < need {
            // Underrun: this output is still real (the stretcher plays a
            // pre-roll behind the read head), but the silence fed after it
            // is not. Rewind to the audible frame and prime again.
            let heard = f.heard.round().max(0.0) as u64;
            f.replay = (reader.position.saturating_sub(heard) as usize).min(src.hist.len);
            f.primed = false;
            f.bridge = false;
            f.refill = true;
            f.fade_left = 0;
            src.stretch.reset();
        }
    } else {
        // The tail: silence through the input latency, then the flush.
        let mut k = 0;
        while k < m {
            if f.zeros_left > 0 {
                let want = f.frac + (m - k) as f64 * ratio;
                let need = (want.floor() as usize).min(STRETCH_IN_FRAMES);
                f.frac = (want - need as f64).clamp(0.0, 1.0);
                let input = &mut src.stretch_in[..need * 2];
                input.fill(0.0);
                src.stretch.process(input, &mut seg[k * 2..m * 2]);
                f.zeros_left = f.zeros_left.saturating_sub(need);
                k = m;
            } else {
                if !f.flushed {
                    src.stretch.flush(&mut src.tail);
                    f.flushed = true;
                    f.tail_pos = 0;
                }
                let have = src.tail.len() / 2 - f.tail_pos;
                let c = (m - k).min(have);
                seg[k * 2..(k + c) * 2]
                    .copy_from_slice(&src.tail[f.tail_pos * 2..(f.tail_pos + c) * 2]);
                f.tail_pos += c;
                seg[(k + c) * 2..m * 2].fill(0.0);
                k = m;
            }
        }
        f.heard += m as f64 * ratio;
    }
    match f.end_at {
        Some(e) if f.heard >= e as f64 => {
            let left = ((e as f64 - heard0) / ratio).ceil().max(0.0) as usize;
            let got = left.min(m);
            seg[got * 2..].fill(0.0);
            f.heard = e as f64;
            (got, true)
        }
        _ => (m, false),
    }
}

/// Mixes direct output (from the history, from source frame `first` on at
/// `ratio` frames per output frame, so it follows the audible frame
/// exactly) with the stretched output in `seg` over the running crossfade.
/// A fade to direct also slides the audible frame onto a whole frame, where
/// direct output takes over.
fn crossfade(
    f: &mut Flow,
    reader: &Reader,
    src: &LoadedSource,
    seg: &mut [f32],
    n: usize,
    first: f64,
    ratio: f64,
) {
    let left = f.fade_left.max(1) as f64;
    let off = if f.fade_to_direct {
        first.round() - first
    } else {
        0.0
    };
    let slide = |k: usize| off * (k as f64 / left).min(1.0);
    f.heard += slide(n);
    for (k, frame) in seg.as_chunks_mut::<2>().0[..n].iter_mut().enumerate() {
        let w = if f.fade_left == 0 {
            1.0
        } else {
            ((FADE - f.fade_left) as f32 + 0.5) / FADE as f32
        };
        // The stretched weight rises into stretch mode, falls out of it.
        let ws = if f.fade_to_direct { 1.0 - w } else { w };
        let p = (first + k as f64 * ratio + slide(k)).max(0.0);
        let i = p.floor();
        let t = (p - i) as f32;
        let back = reader.position.saturating_sub(i as u64) as usize;
        let d = match (src.hist.frame(back), src.hist.frame(back.saturating_sub(1))) {
            (Some(a), Some(b)) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t],
            (Some(a), None) => a,
            _ => *frame,
        };
        frame[0] = frame[0] * ws + d[0] * (1.0 - ws);
        frame[1] = frame[1] * ws + d[1] * (1.0 - ws);
        f.fade_left = f.fade_left.saturating_sub(1);
    }
}
