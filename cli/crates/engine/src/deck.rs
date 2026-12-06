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
//! A deck starts in direct mode: it reads the source with no latency, so a
//! stamped command lands on its exact frame. The first ratio other than 1.0
//! puts it in stretch mode, which runs everything through
//! [`Stretch`] and so plays `latency_frames()` late.
//!
//! - Entering stretch mode while playing ramps out and back in (the
//!   stretcher starts empty).
//! - Inside stretch mode the ratio may change, through 1.0 too, with no
//!   ramp: at exactly 1.0 the stretcher's delayed bypass plays, lined up with
//!   the stretched path.
//! - The deck goes back to direct mode only at a silent boundary: a seek, a
//!   load, or `Rate { ratio: 1.0 }` while paused.
//!
//! # Real-time rules
//!
//! The callback side never allocates or frees: the stretcher and its input
//! buffer are created when the source is loaded (`LoadedSource::new`, on
//! the control thread), and a replaced or stopped source leaves on the drop
//! queue, which a normal thread empties.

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
}

#[derive(Clone, Copy, Default)]
struct SeekState {
    generation: u64,
    frame: u64,
}

/// The control handle of a source: lets the control side move the feeder.
/// Cloned out of a [`DeckSource`] before it is loaded.
#[derive(Clone)]
pub struct SeekControl {
    state: Arc<Mutex<SeekState>>,
}

impl SeekControl {
    /// Asks the feeder to continue from source frame `frame`; returns the new
    /// generation. The deck still needs `DeckCmd::Seek` (which
    /// `Engine::send` turns into this call) to switch to it.
    pub fn seek(&self, frame: u64) -> u64 {
        let mut s = self.state.lock().unwrap_or_else(|p| p.into_inner());
        s.generation += 1;
        s.frame = frame;
        s.generation
    }

    /// The newest generation requested.
    pub fn generation(&self) -> u64 {
        self.current().generation
    }

    fn current(&self) -> SeekState {
        *self.state.lock().unwrap_or_else(|p| p.into_inner())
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

impl DeckSource {
    /// A source with room for `capacity_frames` frames of read-ahead.
    /// `total_frames`, when known, ends playback after that source frame
    /// count; otherwise the feeder ends it with [`SourceFeeder::finish`].
    pub fn new(capacity_frames: usize, total_frames: Option<u64>) -> (DeckSource, SourceFeeder) {
        let (sp, sc) = RingBuffer::new(capacity_frames.max(1) * 2);
        let (mp, mc) = RingBuffer::new(MARKS);
        let control = SeekControl {
            state: Arc::default(),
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
        let s = self.control.current();
        if s.generation == self.generation {
            return None;
        }
        self.generation = s.generation;
        self.position = s.frame;
        self.finished = false;
        Some((s.generation, s.frame))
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
        };
        if self.marks.push(mark).is_err() {
            return 0;
        }
        // Cannot fail: free_frames() checked the room.
        let _ = self.samples.push_entire_slice(&interleaved[..n * 2]);
        self.position += n as u64;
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
        };
        self.finished = self.marks.push(mark).is_ok();
        self.finished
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
}

impl LoadedSource {
    pub fn new(src: DeckSource, rate: u32) -> Self {
        Self {
            src,
            rate,
            stretch: Stretch::new(rate),
            stretch_in: vec![0.0; STRETCH_IN_FRAMES * 2].into_boxed_slice(),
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
                    ctx.emit(EngineEvent::SeekDone {
                        deck,
                        generation: self.generation,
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

/// One deck as the callback owns it. Chain: stretch (bypassed at exactly
/// 1.0) → level → fade gain → transport ramp.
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
    /// In stretch mode (see the module docs); always true when `ratio != 1.0`.
    stretching: bool,
    frac: f64,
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
            stretching: false,
            frac: 0.0,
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
            Op::Volume { .. } => {}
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
        if self.after.is_some() || (self.playing && !self.stretching && ratio != 1.0) {
            // Entering stretch mode is not seamless (the stretcher starts
            // empty): ramp around it. A ratio for a ramp already running
            // waits for its end too.
            self.ramp_out(None, None, Some(ratio), ctx);
        } else if self.playing {
            // Direct at 1.0, or inside stretch mode: both paths line up.
            self.ratio = ratio;
        } else {
            self.set_ratio(ratio);
        }
    }

    /// Sets the ratio at a silent moment, choosing the mode: direct at
    /// exactly 1.0, stretch otherwise.
    fn set_ratio(&mut self, ratio: f64) {
        let stretching = ratio != 1.0;
        if stretching != self.stretching {
            if let Some(src) = self.src.as_mut() {
                src.stretch.reset();
            }
            self.frac = 0.0;
        }
        self.stretching = stretching;
        self.ratio = ratio;
    }

    /// Switches the reader to seek `generation`. The stretcher holds input
    /// from before the seek, so it starts over; at 1.0 the deck goes back to
    /// direct mode.
    fn begin_seek(&mut self, generation: u64) {
        self.reader.begin(generation);
        if self.stretching {
            if let Some(src) = self.src.as_mut() {
                src.stretch.reset();
            }
            self.frac = 0.0;
        }
        self.stretching = self.ratio != 1.0;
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
        self.frac = 0.0;
        self.stretching = self.ratio != 1.0;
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
            let (got, end) = if !self.stretching {
                self.reader.read(&mut src.src, seg, m, ctx, self.id)
            } else {
                read_stretched(
                    &mut self.reader,
                    src,
                    seg,
                    m,
                    self.ratio,
                    &mut self.frac,
                    ctx,
                    self.id,
                )
            };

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
            if got < m && !end && self.reader.acked {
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
                frame: self.reader.position,
                at: now,
            });
            self.last_position = Some(now);
        }
    }
}

/// The stretch path: reads `m * ratio` source frames and stretches them to
/// `m` output frames (at exactly 1.0, the stretcher's delayed bypass). The
/// output count it reports is approximate when the source ran dry.
#[allow(clippy::too_many_arguments)]
fn read_stretched(
    reader: &mut Reader,
    src: &mut LoadedSource,
    seg: &mut [f32],
    m: usize,
    ratio: f64,
    frac: &mut f64,
    ctx: &mut Ctx,
    deck: DeckId,
) -> (usize, bool) {
    let want = *frac + m as f64 * ratio;
    let need = (want.floor() as usize).min(STRETCH_IN_FRAMES);
    *frac = (want - need as f64).clamp(0.0, 1.0);
    let input = &mut src.stretch_in[..need * 2];
    let (got, end) = reader.read(&mut src.src, input, need, ctx, deck);
    input[got * 2..].fill(0.0);
    src.stretch.process(input, seg, ratio);
    let out = if got == need {
        m
    } else {
        ((got as f64 / ratio) as usize).min(m)
    };
    (out, end)
}
