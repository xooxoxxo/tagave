//! Offline render tests for the engine core (task C2).
//!
//! Every test drives the engine through `OfflineOutput` at 48 kHz with
//! synthetic sources. The test feeder runs between render calls, so each
//! test is deterministic.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::sync::{Arc, Mutex};

use tagave_engine::{
    At, Curve, DeckCmd, DeckId, DeckSource, Engine, EngineError, EngineEvent, ErrorTx, EventRx,
    OfflineOutput, Output, OutputError, RenderFn, Reopened, SourceFeeder,
};

// ---------------------------------------------------------------------------
// Allocation guard: counts heap calls made on the current thread while armed.

struct Counting;

thread_local! {
    static ARMED: Cell<bool> = const { Cell::new(false) };
    static CALLS: Cell<usize> = const { Cell::new(0) };
}

fn note_call() {
    let _ = ARMED.try_with(|armed| {
        if armed.get() {
            let _ = CALLS.try_with(|c| c.set(c.get() + 1));
        }
    });
}

// SAFETY: forwards every call to the system allocator unchanged.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        note_call();
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        note_call();
        unsafe { System.dealloc(ptr, layout) }
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        note_call();
        unsafe { System.alloc_zeroed(layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        note_call();
        unsafe { System.realloc(ptr, layout, new_size) }
    }
}

#[global_allocator]
static ALLOC: Counting = Counting;

/// Runs `f` and returns how many allocations and frees it made on this thread.
fn heap_calls(f: impl FnOnce()) -> usize {
    CALLS.with(|c| c.set(0));
    ARMED.with(|a| a.set(true));
    f();
    ARMED.with(|a| a.set(false));
    CALLS.with(|c| c.get())
}

// ---------------------------------------------------------------------------
// Helpers

const RATE: u32 = 48_000;
const RAMP: usize = 480; // 10 ms at 48 kHz
const STEP: f32 = 1.0 / 480.0 + 1e-6;

type Gen = Box<dyn Fn(u64) -> (f32, f32)>;

/// A test feeder: writes generated frames, follows seeks, stops at `total`.
struct Feed {
    feeder: SourceFeeder,
    signal: Gen,
    total: Option<u64>,
    finish: bool,
}

impl Feed {
    fn service(&mut self) {
        self.feeder.poll_seek();
        loop {
            let pos = self.feeder.position();
            let mut n = self.feeder.free_frames().min(1024);
            if let Some(t) = self.total {
                n = n.min(t.saturating_sub(pos) as usize);
            }
            if n == 0 {
                break;
            }
            let mut buf = Vec::with_capacity(n * 2);
            for i in 0..n as u64 {
                let (l, r) = (self.signal)(pos + i);
                buf.push(l);
                buf.push(r);
            }
            if self.feeder.write(&buf) == 0 {
                break;
            }
        }
        if self.finish && Some(self.feeder.position()) == self.total {
            self.feeder.finish();
        }
    }
}

fn source(capacity: usize, total: Option<u64>, signal: Gen) -> (DeckSource, Feed) {
    let (src, feeder) = DeckSource::new(capacity, total);
    let mut feed = Feed {
        feeder,
        signal,
        total,
        finish: false,
    };
    feed.service();
    (src, feed)
}

fn dc() -> Gen {
    Box::new(|_| (1.0, 1.0))
}

fn engine() -> (Engine, EventRx, OfflineOutput) {
    let out = OfflineOutput::new(RATE);
    let (engine, events) = Engine::new(Box::new(out.clone())).expect("engine opens");
    assert_eq!(engine.rate(), RATE);
    (engine, events, out)
}

/// Renders `frames` in blocks of `block`, servicing the feeds before each block.
fn render(
    out: &mut OfflineOutput,
    feeds: &mut [&mut Feed],
    frames: usize,
    block: usize,
) -> Vec<f32> {
    let mut all = Vec::with_capacity(frames * 2);
    let mut done = 0;
    while done < frames {
        for f in feeds.iter_mut() {
            f.service();
        }
        let n = block.min(frames - done);
        all.extend(out.render(n));
        done += n;
    }
    all
}

fn left(buf: &[f32]) -> Vec<f32> {
    buf.chunks(2).map(|f| f[0]).collect()
}

fn drain(events: &mut EventRx) -> Vec<EngineEvent> {
    let mut v = Vec::new();
    while let Some(e) = events.try_recv() {
        v.push(e);
    }
    v
}

fn max_step(l: &[f32]) -> f32 {
    l.windows(2)
        .map(|w| (w[1] - w[0]).abs())
        .fold(0.0, f32::max)
}

// ---------------------------------------------------------------------------
// Tests

#[test]
fn gapless_handover() {
    const N: u64 = 4800;
    let (engine, mut events, mut out) = engine();
    let (a, mut fa) = source(16_384, Some(N), Box::new(|i| (i as f32, i as f32)));
    let (b, mut fb) = source(
        16_384,
        Some(N),
        Box::new(|i| ((N + i) as f32, (N + i) as f32)),
    );
    engine.load(DeckId::A, a).unwrap();
    engine.load(DeckId::B, b).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(DeckId::B, At::Sample(N), DeckCmd::Start { ramp: false })
        .unwrap();

    let buf = render(&mut out, &mut [&mut fa, &mut fb], 2 * N as usize, 300);
    for (k, frame) in buf.chunks(2).enumerate() {
        assert_eq!(frame[0], k as f32, "left at frame {k}");
        assert_eq!(frame[1], k as f32, "right at frame {k}");
    }
    let ev = drain(&mut events);
    assert!(
        ev.contains(&EngineEvent::Ended {
            deck: DeckId::A,
            at: N
        }),
        "{ev:?}"
    );
    assert!(
        ev.contains(&EngineEvent::Started {
            deck: DeckId::B,
            at: N
        }),
        "{ev:?}"
    );
}

#[test]
fn pause_has_no_click() {
    const P: usize = 1000;
    let (engine, _events, mut out) = engine();
    let (a, mut fa) = source(16_384, None, dc());
    engine.load(DeckId::A, a).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(DeckId::A, At::Sample(P as u64), DeckCmd::Pause)
        .unwrap();

    let l = left(&render(&mut out, &mut [&mut fa], 4000, 256));
    assert!(
        l[..P].iter().all(|&s| s == 1.0),
        "full level before the pause"
    );
    assert!(max_step(&l) <= STEP, "max step {}", max_step(&l));
    // The envelope falls linearly to 0 over 480 frames.
    for k in 0..RAMP {
        let want = 1.0 - (k + 1) as f32 / RAMP as f32;
        assert!(
            (l[P + k] - want).abs() < 1e-5,
            "frame {} = {}",
            P + k,
            l[P + k]
        );
    }
    assert!(
        l[P + RAMP - 1..].iter().all(|&s| s == 0.0),
        "silence after the ramp"
    );
}

#[test]
fn seek_ramps_out_and_in() {
    const S: usize = 1000;
    let (engine, mut events, mut out) = engine();
    let (a, mut fa) = source(4096, None, dc());
    engine.load(DeckId::A, a).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(
            DeckId::A,
            At::Sample(S as u64),
            DeckCmd::Seek { frame: 10_000 },
        )
        .unwrap();

    let l = left(&render(&mut out, &mut [&mut fa], 6000, 256));
    assert!(l[..S].iter().all(|&s| s == 1.0));
    assert!(max_step(&l) <= STEP, "max step {}", max_step(&l));
    assert_eq!(l[S + RAMP - 1], 0.0, "ramped out before the jump");
    assert!(
        l[S + 3 * RAMP..].iter().all(|&s| s == 1.0),
        "ramped back in"
    );
    let ev = drain(&mut events);
    assert!(
        ev.contains(&EngineEvent::SeekDone {
            deck: DeckId::A,
            generation: 1
        }),
        "{ev:?}"
    );
}

#[test]
fn seek_beyond_read_ahead() {
    // Left carries the source frame number + 1, right is 1.0, so left/right
    // names the frame whatever gain was applied.
    const S: usize = 1000;
    const TARGET: u64 = 200_000;
    let (engine, mut events, mut out) = engine();
    let (a, mut fa) = source(48_000, None, Box::new(|i| ((i + 1) as f32, 1.0)));
    engine.load(DeckId::A, a).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(
            DeckId::A,
            At::Sample(S as u64),
            DeckCmd::Seek { frame: TARGET },
        )
        .unwrap();

    let buf = render(&mut out, &mut [&mut fa], 8000, 256);
    let mut next_new = TARGET + 1;
    for (k, f) in buf.chunks(2).enumerate() {
        if f[1] == 0.0 {
            assert_eq!(f[0], 0.0, "frame {k}");
            continue;
        }
        let frame = f64::from(f[0]) / f64::from(f[1]);
        if k < S + RAMP {
            assert!((frame - (k + 1) as f64).abs() < 0.1, "frame {k}: {frame}");
        } else {
            assert!(
                (frame - next_new as f64).abs() < 0.5,
                "stale or out-of-order data at output frame {k}: source frame {frame}, want {next_new}"
            );
            next_new += 1;
        }
    }
    assert!(next_new > TARGET + 4000, "new data played: {next_new}");
    let ev = drain(&mut events);
    assert!(ev.contains(&EngineEvent::SeekDone {
        deck: DeckId::A,
        generation: 1
    }));
}

#[test]
fn stamped_command_lands_on_sample() {
    let (engine, _events, mut out) = engine();
    let (a, mut fa) = source(16_384, None, dc());
    engine.load(DeckId::A, a).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(DeckId::A, At::Sample(1000), DeckCmd::Level { db: -6.0 })
        .unwrap();

    let l = left(&render(&mut out, &mut [&mut fa], 2000, 256));
    assert_eq!(l[999], 1.0);
    assert!(
        (l[1000] - 0.501_187).abs() < 1e-4,
        "frame 1000 = {}",
        l[1000]
    );
    assert!((l[1999] - 0.501_187).abs() < 1e-4);
}

#[test]
fn equal_power_crossfade() {
    // Deck A plays on the left channel only, deck B on the right, so each
    // channel of the output is one deck's gain.
    const T: u64 = 1000;
    const F: u32 = 4800;
    let (engine, _events, mut out) = engine();
    let (a, mut fa) = source(16_384, None, Box::new(|_| (1.0, 0.0)));
    let (b, mut fb) = source(16_384, None, Box::new(|_| (0.0, 1.0)));
    engine.load(DeckId::A, a).unwrap();
    engine.load(DeckId::B, b).unwrap();
    let silent = DeckCmd::Fade {
        to: 0.0,
        frames: 0,
        curve: Curve::Linear,
    };
    engine.send(DeckId::B, At::Now, silent).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(DeckId::B, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    let out_fade = DeckCmd::Fade {
        to: 0.0,
        frames: F,
        curve: Curve::EqualPowerOut,
    };
    let in_fade = DeckCmd::Fade {
        to: 1.0,
        frames: F,
        curve: Curve::EqualPowerIn,
    };
    engine.send(DeckId::A, At::Sample(T), out_fade).unwrap();
    engine.send(DeckId::B, At::Sample(T), in_fade).unwrap();

    let buf = render(&mut out, &mut [&mut fa, &mut fb], 8000, 256);
    let frames: Vec<(f32, f32)> = buf.chunks(2).map(|f| (f[0], f[1])).collect();
    assert_eq!(frames[T as usize - 1], (1.0, 0.0));
    for (k, &(o, i)) in frames.iter().enumerate().skip(T as usize).take(F as usize) {
        let p = o * o + i * i;
        assert!(
            (p - 1.0).abs() <= 1e-3,
            "frame {k}: out {o} in {i} power {p}"
        );
    }
    let end = (T + u64::from(F)) as usize;
    assert!(frames[end - 1].0.abs() < 1e-6 && (frames[end - 1].1 - 1.0).abs() < 1e-6);
    assert_eq!(frames[7999], (0.0, 1.0));
}

#[test]
fn underrun_reports_and_recovers() {
    let (engine, mut events, mut out) = engine();
    let (src, feeder) = DeckSource::new(48_000, None);
    let mut fa = Feed {
        feeder,
        signal: dc(),
        total: Some(1000),
        finish: false,
    };
    fa.service();
    engine.load(DeckId::A, src).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();

    let l = left(&render(&mut out, &mut [&mut fa], 3000, 256));
    assert!(l[..1000].iter().all(|&s| s == 1.0));
    assert!(l[1000..].iter().all(|&s| s == 0.0), "silence while dry");
    let ev = drain(&mut events);
    let underruns = ev
        .iter()
        .filter(|e| matches!(e, EngineEvent::Underrun { .. }))
        .count();
    assert_eq!(underruns, 1, "{ev:?}");
    assert!(!ev.iter().any(|e| matches!(e, EngineEvent::Ended { .. })));

    // Data arrives again: playback resumes with a ramp in, no new underrun.
    fa.total = Some(4000);
    let l = left(&render(&mut out, &mut [&mut fa], 1000, 256));
    assert!(l[0] > 0.0 && l[0] < 0.01, "ramps in from silence: {}", l[0]);
    assert!(max_step(&l) <= STEP);
    assert!(l[RAMP..].iter().all(|&s| s == 1.0));
    let ev = drain(&mut events);
    assert!(
        !ev.iter().any(|e| matches!(e, EngineEvent::Underrun { .. })),
        "{ev:?}"
    );
}

#[test]
fn ended_event() {
    let (engine, mut events, mut out) = engine();
    let (a, mut fa) = source(16_384, Some(3000), dc());
    engine.load(DeckId::A, a).unwrap();
    engine
        .send(DeckId::A, At::Sample(500), DeckCmd::Start { ramp: false })
        .unwrap();
    let l = left(&render(&mut out, &mut [&mut fa], 5000, 256));
    assert!(l[3499] == 1.0 && l[3500] == 0.0);
    let ev = drain(&mut events);
    assert!(
        ev.contains(&EngineEvent::Started {
            deck: DeckId::A,
            at: 500
        }),
        "{ev:?}"
    );
    assert!(
        ev.contains(&EngineEvent::Ended {
            deck: DeckId::A,
            at: 3500
        }),
        "{ev:?}"
    );
    assert!(
        !ev.iter().any(|e| matches!(e, EngineEvent::Underrun { .. })),
        "{ev:?}"
    );
}

#[test]
fn ended_event_from_end_mark() {
    // No total length: the feeder closes the stream in band.
    let (engine, mut events, mut out) = engine();
    let (src, feeder) = DeckSource::new(16_384, None);
    let mut fa = Feed {
        feeder,
        signal: dc(),
        total: Some(2000),
        finish: true,
    };
    fa.service();
    engine.load(DeckId::A, src).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    render(&mut out, &mut [&mut fa], 4000, 256);
    let ev = drain(&mut events);
    assert!(
        ev.contains(&EngineEvent::Ended {
            deck: DeckId::A,
            at: 2000
        }),
        "{ev:?}"
    );
    assert!(
        !ev.iter().any(|e| matches!(e, EngineEvent::Underrun { .. })),
        "{ev:?}"
    );
}

#[test]
fn master_volume_ramps() {
    let (engine, _events, mut out) = engine();
    let (a, mut fa) = source(16_384, None, dc());
    engine.load(DeckId::A, a).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    engine.volume(At::Sample(1000), 0.5).unwrap();
    let l = left(&render(&mut out, &mut [&mut fa], 3000, 256));
    assert_eq!(l[999], 1.0);
    assert!(l[1000] < 1.0 && l[1000] > 0.99);
    assert!(max_step(&l) <= 0.5 / 480.0 + 1e-6);
    assert!(l[1000 + RAMP..].iter().all(|&s| (s - 0.5).abs() < 1e-6));
}

#[test]
fn rate_one_is_bypass() {
    let (engine, _events, mut out) = engine();
    let (a, mut fa) = source(16_384, None, Box::new(|i| (i as f32, -(i as f32))));
    engine.load(DeckId::A, a).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Rate { ratio: 2.0 })
        .unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Rate { ratio: 1.0 })
        .unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    let buf = render(&mut out, &mut [&mut fa], 6000, 256);
    for (k, f) in buf.chunks(2).enumerate() {
        assert_eq!((f[0], f[1]), (k as f32, -(k as f32)), "frame {k}");
    }
}

#[test]
fn rate_two_reads_twice_as_fast() {
    let (engine, mut events, mut out) = engine();
    let sine: Gen = Box::new(|i| {
        let s = 0.5 * (i as f32 * 440.0 * std::f32::consts::TAU / RATE as f32).sin();
        (s, s)
    });
    let (a, mut fa) = source(16_384, None, sine);
    engine.load(DeckId::A, a).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Rate { ratio: 2.0 })
        .unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    let l = left(&render(&mut out, &mut [&mut fa], 48_000, 1024));

    let last = drain(&mut events)
        .into_iter()
        .filter_map(|e| match e {
            EngineEvent::Position {
                deck: DeckId::A,
                frame,
                at,
            } => Some((frame, at)),
            _ => None,
        })
        .next_back()
        .expect("position events");
    assert!(last.1 > 40_000, "late position event: {last:?}");
    assert!(
        (last.0 as i64 - 2 * last.1 as i64).abs() <= 2,
        "consumed {} source frames in {} output frames",
        last.0,
        last.1
    );
    let tail = &l[24_000..];
    let rms = (tail.iter().map(|s| s * s).sum::<f32>() / tail.len() as f32).sqrt();
    assert!(rms > 0.1 && rms < 0.6, "stretched output rms {rms}");
    assert!(l.iter().all(|s| s.is_finite()));
}

#[test]
fn render_does_not_allocate() {
    let (engine, mut events, mut out) = engine();
    let (a, mut fa) = source(16_384, Some(12_000), dc());
    let (b, mut fb) = source(16_384, None, Box::new(|i| ((i % 100) as f32 / 100.0, 0.5)));
    let (c, mut fc) = source(16_384, None, dc());
    engine.load(DeckId::A, a).unwrap();
    engine.load(DeckId::B, b).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: true })
        .unwrap();
    engine
        .send(DeckId::B, At::Now, DeckCmd::Rate { ratio: 1.5 })
        .unwrap();
    engine
        .send(DeckId::B, At::Now, DeckCmd::Start { ramp: true })
        .unwrap();
    engine
        .send(DeckId::A, At::Sample(700), DeckCmd::Level { db: -3.0 })
        .unwrap();
    let fade = DeckCmd::Fade {
        to: 0.2,
        frames: 2000,
        curve: Curve::EqualPowerOut,
    };
    engine.send(DeckId::A, At::Sample(900), fade).unwrap();
    engine
        .send(DeckId::A, At::Sample(1500), DeckCmd::Seek { frame: 5000 })
        .unwrap();
    // Back to exactly 1.0 while playing in stretch mode: a crossfade into
    // direct output, which replays the frames the stretcher held. Deck A
    // enters stretch mode while playing at 4000 (pre-roll, crossfade) and
    // runs into its end (silence, flush).
    engine
        .send(DeckId::B, At::Sample(2000), DeckCmd::Rate { ratio: 1.0 })
        .unwrap();
    engine
        .send(DeckId::B, At::Sample(2500), DeckCmd::Pause)
        .unwrap();
    engine.volume(At::Sample(3000), 0.7).unwrap();
    engine
        .send(DeckId::A, At::Sample(4000), DeckCmd::Rate { ratio: 0.8 })
        .unwrap();

    let mut buf = vec![0.0f32; 512 * 2];
    let mut calls = 0;
    for _ in 0..20 {
        fa.service();
        fb.service();
        calls += heap_calls(|| out.render_into(&mut buf));
    }
    // Replace deck B, then stop it: both old sources must leave on the drop
    // queue, not be freed in the callback.
    engine.load(DeckId::B, c).unwrap();
    engine
        .send(DeckId::B, At::Now, DeckCmd::Start { ramp: true })
        .unwrap();
    engine
        .send(DeckId::B, At::Sample(engine.now() + 1000), DeckCmd::Stop)
        .unwrap();
    for _ in 0..20 {
        fa.service();
        fc.service();
        calls += heap_calls(|| out.render_into(&mut buf));
    }
    assert_eq!(calls, 0, "the render callback touched the heap");
    // The replaced and the stopped source were freed off the audio thread.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while !(fb.feeder.is_abandoned() && fc.feeder.is_abandoned()) {
        assert!(
            std::time::Instant::now() < deadline,
            "old sources never freed"
        );
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let ev = drain(&mut events);
    assert!(
        ev.iter().any(|e| matches!(e, EngineEvent::SeekDone { .. })),
        "{ev:?}"
    );
    assert!(
        ev.iter().any(|e| matches!(e, EngineEvent::Ended { .. })),
        "{ev:?}"
    );
}

// ---------------------------------------------------------------------------
// Output failure

/// A fake device: renders on demand and can fail through its `ErrorTx`.
#[derive(Clone, Default)]
struct FakeOutput {
    inner: Arc<Mutex<FakeState>>,
}

#[derive(Default)]
struct FakeState {
    render: Option<RenderFn>,
    errors: Option<ErrorTx>,
}

impl Output for FakeOutput {
    fn open(&mut self, render: RenderFn, errors: ErrorTx) -> Result<u32, OutputError> {
        let mut s = self.inner.lock().unwrap();
        s.render = Some(render);
        s.errors = Some(errors);
        Ok(RATE)
    }
    fn close(&mut self) {
        let mut s = self.inner.lock().unwrap();
        s.render = None;
        s.errors = None;
    }
    fn channels(&self) -> u16 {
        2
    }
}

impl FakeOutput {
    fn render(&self, feeds: &mut [&mut Feed], frames: usize) -> Vec<f32> {
        for f in feeds.iter_mut() {
            f.service();
        }
        let mut buf = vec![0.0; frames * 2];
        if let Some(r) = self.inner.lock().unwrap().render.as_mut() {
            r(&mut buf);
        }
        buf
    }
    fn fail(&self) {
        let s = self.inner.lock().unwrap();
        s.errors
            .as_ref()
            .expect("open")
            .send(OutputError::Stream("device unplugged".into()));
    }
}

#[test]
fn output_lost_after_start() {
    let fake = FakeOutput::default();
    let (engine, mut events) = Engine::new(Box::new(fake.clone())).unwrap();
    let (a, mut fa) = source(16_384, None, dc());
    engine.load(DeckId::A, a).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    let l = left(&fake.render(&mut [&mut fa], 512));
    assert!(l.iter().all(|&s| s == 1.0));

    fake.fail();
    fake.fail();
    let ev = drain(&mut events);
    let lost = ev.iter().filter(|e| **e == EngineEvent::OutputLost).count();
    assert_eq!(lost, 1, "one OutputLost per failure episode: {ev:?}");

    // If the stream keeps calling back, the deck is already paused.
    let l = left(&fake.render(&mut [&mut fa], 512));
    assert!(l.iter().all(|&s| s == 0.0));
}

#[test]
fn output_lost() {
    let fake = FakeOutput::default();
    let (mut engine, mut events) = Engine::new(Box::new(fake.clone())).unwrap();
    let (a, mut fa) = source(16_384, None, Box::new(|_| (1.0, 0.0)));
    let (b, mut fb) = source(16_384, None, Box::new(|_| (0.0, 1.0)));
    engine.load(DeckId::A, a).unwrap();
    engine.load(DeckId::B, b).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(DeckId::B, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    let buf = fake.render(&mut [&mut fa, &mut fb], 512);
    assert_eq!((buf[1020], buf[1021]), (1.0, 1.0));

    // The device dies and never calls back again; the daemon reopens it.
    fake.fail();
    assert!(drain(&mut events).contains(&EngineEvent::OutputLost));
    engine.close_output();
    assert!(!engine.reopen_output().expect("reopen").changed);

    // Both decks come back paused, with their sources still loaded.
    let buf = fake.render(&mut [&mut fa, &mut fb], 512);
    assert!(buf.iter().all(|&s| s == 0.0), "every deck is paused");
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(DeckId::B, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    let buf = fake.render(&mut [&mut fa, &mut fb], 512);
    assert_eq!(
        (buf[1020], buf[1021]),
        (1.0, 1.0),
        "decks resume after reopen"
    );

    // A failure after the reopen is reported again.
    fake.fail();
    assert!(drain(&mut events).contains(&EngineEvent::OutputLost));
}

// ---------------------------------------------------------------------------
// Fix round 1

fn wait_abandoned(feeds: &[&Feed]) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while !feeds.iter().all(|f| f.feeder.is_abandoned()) {
        assert!(std::time::Instant::now() < deadline, "sources never freed");
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
}

#[test]
fn seek_in_stretch_mode_drops_stale_audio() {
    // Left carries the material before the seek target, right the material
    // from it. After the jump the left input is exact silence, so anything
    // on the left can only be the pre-seek tail held inside the stretcher.
    const S: usize = 24_000;
    const TARGET: u64 = 200_000;
    let (engine, mut events, mut out) = engine();
    let signal: Gen = Box::new(|i| if i >= TARGET { (0.0, 1.0) } else { (1.0, 0.0) });
    let (a, mut fa) = source(48_000, None, signal);
    engine.load(DeckId::A, a).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Rate { ratio: 1.5 })
        .unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(
            DeckId::A,
            At::Sample(S as u64),
            DeckCmd::Seek { frame: TARGET },
        )
        .unwrap();

    let buf = render(&mut out, &mut [&mut fa], 48_000, 512);
    let (l, r): (Vec<f32>, Vec<f32>) = buf.chunks(2).map(|f| (f[0], f[1])).unzip();
    let peak = |s: &[f32]| s.iter().fold(0.0f32, |m, v| m.max(v.abs()));
    assert!(
        peak(&l[S - 4800..S]) > 0.5,
        "the stretcher plays the old position"
    );
    let stale = peak(&l[S + RAMP..]);
    assert!(stale < 1e-3, "pre-seek audio after the seek: {stale}");
    assert!(peak(&r[S + 8000..]) > 0.5, "the new position plays");
    let ev = drain(&mut events);
    assert!(ev.contains(&EngineEvent::SeekDone {
        deck: DeckId::A,
        generation: 1
    }));
}

#[test]
fn seek_on_full_queue_errors_without_stall() {
    let (engine, mut events, mut out) = engine();
    let (a, mut fa) = source(16_384, None, dc());
    engine.load(DeckId::A, a).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    render(&mut out, &mut [&mut fa], 512, 512);

    let mut sent = 0;
    while engine
        .send(DeckId::A, At::Now, DeckCmd::Level { db: 0.0 })
        .is_ok()
    {
        sent += 1;
        assert!(sent < 10_000, "the queue never filled");
    }
    let err = engine.send(DeckId::A, At::Now, DeckCmd::Seek { frame: 9000 });
    assert!(matches!(err, Err(EngineError::CommandQueueFull)), "{err:?}");
    assert_eq!(fa.feeder.poll_seek(), None, "the feeder did not move");

    // Drain the queue, then seek for real: the deck follows.
    render(&mut out, &mut [&mut fa], 8 * 512, 512);
    engine
        .send(DeckId::A, At::Now, DeckCmd::Seek { frame: 9000 })
        .unwrap();
    let l = left(&render(&mut out, &mut [&mut fa], 4096, 512));
    assert!(
        l[4000..].iter().all(|&s| s == 1.0),
        "playing after the seek"
    );
    let ev = drain(&mut events);
    assert!(
        ev.contains(&EngineEvent::SeekDone {
            deck: DeckId::A,
            generation: 1
        }),
        "{ev:?}"
    );
}

#[test]
fn seek_stamped_before_load_applies_to_new_source() {
    let (engine, mut events, mut out) = engine();
    let (a, mut fa) = source(16_384, None, dc());
    engine.load(DeckId::A, a).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    render(&mut out, &mut [&mut fa], 1024, 512);

    // Left/right names the source frame.
    let (b, mut fb) = source(16_384, None, Box::new(|i| ((i + 1) as f32, 1.0)));
    engine.load(DeckId::A, b).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(DeckId::A, At::Sample(500), DeckCmd::Seek { frame: 5000 })
        .unwrap();
    let buf = render(&mut out, &mut [&mut fb], 4096, 512);
    let last = &buf[buf.len() - 2..];
    assert!(last[1] > 0.0, "the deck stalled");
    let frame = f64::from(last[0]) / f64::from(last[1]);
    assert!(
        frame > 5000.0,
        "played from frame {frame}, not from the seek"
    );
    let ev = drain(&mut events);
    assert!(
        ev.contains(&EngineEvent::SeekDone {
            deck: DeckId::A,
            generation: 1
        }),
        "{ev:?}"
    );
}

#[test]
fn seek_for_a_replaced_source_is_dropped() {
    let (engine, _events, mut out) = engine();
    let (a, mut fa) = source(16_384, None, dc());
    engine.load(DeckId::A, a).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    render(&mut out, &mut [&mut fa], 1024, 512);

    // Issued against source a, due after b replaced it.
    engine
        .send(DeckId::A, At::Sample(3000), DeckCmd::Seek { frame: 9000 })
        .unwrap();
    let (b, mut fb) = source(16_384, None, dc());
    engine.load(DeckId::A, b).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    let l = left(&render(&mut out, &mut [&mut fb], 6000, 512));
    assert!(
        l.iter().all(|&s| s == 1.0),
        "b plays on, untouched by a's seek"
    );
}

#[test]
fn reopen_at_new_rate_unloads_decks() {
    let (mut engine, mut events, mut out) = engine();
    let (a, mut fa) = source(16_384, None, dc());
    let (b, mut fb) = source(16_384, None, dc());
    engine.load(DeckId::A, a).unwrap();
    engine.load(DeckId::B, b).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(DeckId::B, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    render(&mut out, &mut [&mut fa, &mut fb], 1024, 512);

    out.set_rate(44_100);
    let r = engine.reopen_output().unwrap();
    assert_eq!(
        r,
        Reopened {
            rate: 44_100,
            changed: true
        }
    );
    assert_eq!(engine.rate(), 44_100);
    let buf = render(&mut out, &mut [&mut fa, &mut fb], 1024, 512);
    assert!(buf.iter().all(|&s| s == 0.0), "old-rate sources are gone");
    wait_abandoned(&[&fa, &fb]);

    // A start on an empty deck does nothing.
    drain(&mut events);
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    render(&mut out, &mut [], 512, 512);
    let ev = drain(&mut events);
    assert!(
        !ev.iter().any(|e| matches!(e, EngineEvent::Started { .. })),
        "{ev:?}"
    );
}

#[test]
fn critical_events_survive_a_full_ring() {
    // Nobody reads events while both decks play long enough to fill the ring
    // with positions; the end of deck A must still arrive.
    const END: u64 = 1_300_000;
    let (engine, mut events, mut out) = engine();
    let (a, mut fa) = source(65_536, Some(END), dc());
    let (b, mut fb) = source(65_536, None, dc());
    engine.load(DeckId::A, a).unwrap();
    engine.load(DeckId::B, b).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(DeckId::B, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    let mut buf = vec![0.0f32; 2400 * 2];
    let mut done = 0u64;
    while done < END + 48_000 {
        fa.service();
        fb.service();
        out.render_into(&mut buf);
        done += 2400;
    }
    let ev = drain(&mut events);
    let positions = ev
        .iter()
        .filter(|e| matches!(e, EngineEvent::Position { .. }))
        .count();
    assert!(
        positions > 900,
        "the ring filled with positions: {positions}"
    );
    assert!(
        ev.contains(&EngineEvent::Ended {
            deck: DeckId::A,
            at: END
        }),
        "Ended was lost"
    );
}

#[test]
fn output_lost_clears_pending_starts() {
    let fake = FakeOutput::default();
    let (mut engine, _events) = Engine::new(Box::new(fake.clone())).unwrap();
    let (a, mut fa) = source(16_384, None, Box::new(|_| (1.0, 0.0)));
    let (b, mut fb) = source(16_384, None, Box::new(|_| (0.0, 1.0)));
    engine.load(DeckId::A, a).unwrap();
    engine.load(DeckId::B, b).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    // Queued before the loss, due after the reopen.
    engine
        .send(DeckId::B, At::Sample(3000), DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(
            DeckId::B,
            At::Sample(3000),
            DeckCmd::Fade {
                to: 0.5,
                frames: 0,
                curve: Curve::Linear,
            },
        )
        .unwrap();
    fake.render(&mut [&mut fa, &mut fb], 512);

    fake.fail();
    engine.close_output();
    engine.reopen_output().unwrap();
    for _ in 0..12 {
        let buf = fake.render(&mut [&mut fa, &mut fb], 512);
        assert!(buf.iter().all(|&s| s == 0.0), "a deck started by itself");
    }
    // A start sent after the reopen plays, at the untouched fade level.
    engine
        .send(DeckId::B, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    let buf = fake.render(&mut [&mut fa, &mut fb], 512);
    assert_eq!((buf[1020], buf[1021]), (0.0, 1.0));
}

// ---------------------------------------------------------------------------
// C3: parked findings from the C2 review

/// An output whose `open` can be made to fail.
#[derive(Clone)]
struct Flaky {
    out: OfflineOutput,
    fail: Arc<Mutex<bool>>,
}

impl Output for Flaky {
    fn open(&mut self, render: RenderFn, errors: ErrorTx) -> Result<u32, OutputError> {
        if *self.fail.lock().unwrap() {
            return Err(OutputError::NoDevice);
        }
        self.out.open(render, errors)
    }
    fn close(&mut self) {
        self.out.close();
    }
    fn channels(&self) -> u16 {
        2
    }
}

#[test]
fn close_output_refuses_loads_until_reopened() {
    let (mut engine, _events) = Engine::new(Box::new(OfflineOutput::new(RATE))).unwrap();
    engine.close_output();
    assert_eq!(engine.rate(), 0, "no output, no rate");
    let (b, _fb) = source(16_384, None, dc());
    assert!(
        matches!(engine.load(DeckId::B, b), Err(EngineError::NoOutput)),
        "load after close"
    );
    let r = engine.reopen_output().expect("reopen");
    assert_eq!(
        r,
        Reopened {
            rate: RATE,
            changed: false
        }
    );
    let (b, _fb) = source(16_384, None, dc());
    engine.load(DeckId::B, b).expect("load after reopen");
}

#[test]
fn failed_reopen_keeps_the_last_good_rate() {
    let flaky = Flaky {
        out: OfflineOutput::new(RATE),
        fail: Arc::new(Mutex::new(false)),
    };
    let mut out = flaky.out.clone();
    let (mut engine, _events) = Engine::new(Box::new(flaky.clone())).unwrap();
    let (a, mut fa) = source(16_384, None, dc());
    engine.load(DeckId::A, a).unwrap();

    *flaky.fail.lock().unwrap() = true;
    assert!(engine.reopen_output().is_err());
    // No output: a load cannot be prepared for a rate, so it is refused.
    let (b, _fb) = source(16_384, None, dc());
    assert!(
        matches!(engine.load(DeckId::B, b), Err(EngineError::NoOutput)),
        "load without an output"
    );

    // The device comes back at the same rate: nothing changed, deck A kept.
    *flaky.fail.lock().unwrap() = false;
    let r = engine.reopen_output().expect("reopen");
    assert_eq!(
        r,
        Reopened {
            rate: RATE,
            changed: false
        }
    );
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    let l = left(&render(&mut out, &mut [&mut fa], 1024, 512));
    assert!(
        l.iter().all(|&s| s == 1.0),
        "deck A survived the failed reopen"
    );
}

#[test]
fn failed_reopen_then_new_rate_reports_changed() {
    let flaky = Flaky {
        out: OfflineOutput::new(RATE),
        fail: Arc::new(Mutex::new(true)),
    };
    *flaky.fail.lock().unwrap() = false;
    let (mut engine, _events) = Engine::new(Box::new(flaky.clone())).unwrap();
    *flaky.fail.lock().unwrap() = true;
    assert!(engine.reopen_output().is_err());
    assert!(engine.reopen_output().is_err());
    *flaky.fail.lock().unwrap() = false;
    flaky.out.set_rate(44_100);
    assert_eq!(
        engine.reopen_output().unwrap(),
        Reopened {
            rate: 44_100,
            changed: true
        }
    );
}

#[test]
fn a_dry_stretched_deck_reports_one_underrun_and_waits_for_data() {
    // At 1.05 the feeder stops writing mid-play. The deck must say so once
    // (Underrun), stay silent without pre-rolling again on every block, and
    // play on when the feeder resumes. It starts at 1.5, so at the stall
    // the history holds more than a pre-roll at 1.05: that alone must not
    // count as new data.
    let (engine, mut events, mut out) = engine();
    let sine = |i: u64| {
        let v = (i as f32 * std::f32::consts::TAU * 1000.0 / RATE as f32).sin() * 0.5;
        (v, v)
    };
    let (a, mut fa) = source(16_384, None, Box::new(sine));
    let control = a.control();
    engine.load(DeckId::A, a).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Rate { ratio: 1.5 })
        .unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(DeckId::A, At::Sample(10_240), DeckCmd::Rate { ratio: 1.05 })
        .unwrap();
    let start = control.prerolls();
    render(&mut out, &mut [&mut fa], 512 * 40, 512);
    assert_eq!(control.prerolls() - start, 1, "one pre-roll to start");
    assert!(
        !drain(&mut events)
            .iter()
            .any(|e| matches!(e, EngineEvent::Underrun { .. }))
    );

    // The feeder stalls: the ring (16 384 frames) runs dry within 32 blocks.
    let dry_from = control.prerolls();
    let mut buf = vec![0.0f32; 512 * 2];
    let mut calls = 0;
    for _ in 0..80 {
        calls += heap_calls(|| out.render_into(&mut buf));
    }
    assert_eq!(calls, 0, "the render callback touched the heap");
    assert_eq!(control.prerolls() - dry_from, 0, "pre-rolled while dry");
    assert!(buf.iter().all(|v| *v == 0.0), "silent while dry");
    let ev = drain(&mut events);
    let underruns = ev
        .iter()
        .filter(|e| matches!(e, EngineEvent::Underrun { deck: DeckId::A }))
        .count();
    assert_eq!(underruns, 1, "{ev:?}");

    // A trickle (64 frames a block) is not enough to start again.
    for _ in 0..20 {
        let pos = fa.feeder.position();
        let few: Vec<f32> = (pos..pos + 64).flat_map(|i| [sine(i).0; 2]).collect();
        assert_eq!(fa.feeder.write(&few), 64);
        calls += heap_calls(|| out.render_into(&mut buf));
    }
    assert_eq!(calls, 0, "the render callback touched the heap");
    assert_eq!(control.prerolls() - dry_from, 0, "trickle");
    assert!(
        !drain(&mut events)
            .iter()
            .any(|e| matches!(e, EngineEvent::Underrun { .. }))
    );

    // The feeder resumes: one pre-roll, then sound, and no new underrun.
    let resumed = control.prerolls();
    let tail = render(&mut out, &mut [&mut fa], 512 * 40, 512);
    assert_eq!(control.prerolls() - resumed, 1);
    let l = left(&tail);
    let rms = (l[10_240..].iter().map(|v| v * v).sum::<f32>() / (l.len() - 10_240) as f32).sqrt();
    assert!((rms - 0.354).abs() < 0.05, "rms {rms} after resuming");
    assert!(
        !drain(&mut events)
            .iter()
            .any(|e| matches!(e, EngineEvent::Underrun { .. }))
    );
}

#[test]
fn a_stretched_deck_waits_once_for_a_seek_stamped_past_its_audio() {
    // At 1.05 the feeder moves on as soon as a seek is sent, so the deck
    // runs out of old frames before the seek applies. The ring then fills
    // with frames of the new position, which must not count as data yet:
    // one Underrun, no pre-roll until the seek, then clean playback.
    // (blocks played without refilling before the seek, frames ahead)
    for (drained, ahead) in [(0, 24_064), (0, 48_128), (28, 2_048)] {
        let case = format!("{drained} blocks drained, seek {ahead} ahead");
        let (engine, mut events, mut out) = engine();
        // Silent up to frame 1 000 000, then a sine: sound after the seek
        // can only come from the new position.
        let signal = |i: u64| {
            let v = (i as f32 * 0.13).sin() * 0.5;
            if i < 1_000_000 { (0.0, 0.0) } else { (v, v) }
        };
        let (a, mut fa) = source(16_384, None, Box::new(signal));
        let control = a.control();
        engine.load(DeckId::A, a).unwrap();
        engine
            .send(DeckId::A, At::Now, DeckCmd::Rate { ratio: 1.05 })
            .unwrap();
        engine
            .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
            .unwrap();
        render(&mut out, &mut [&mut fa], 512 * 10, 512);
        render(&mut out, &mut [], 512 * drained, 512);
        assert!(
            !drain(&mut events)
                .iter()
                .any(|e| matches!(e, EngineEvent::Underrun { .. })),
            "{case}: dry too early"
        );
        assert_eq!(control.prerolls(), 1, "{case}");

        let seek = DeckCmd::Seek { frame: 1_000_000 };
        let at = At::Sample(engine.now() + ahead as u64);
        engine.send(DeckId::A, at, seek).unwrap();
        let mut buf = vec![0.0f32; 512 * 2];
        let mut calls = 0;
        let mut ev = Vec::new();
        for _ in 0..ahead / 512 {
            fa.service();
            calls += heap_calls(|| out.render_into(&mut buf));
            ev.extend(drain(&mut events));
        }
        let underruns = |ev: &[EngineEvent]| {
            ev.iter()
                .filter(|e| matches!(e, EngineEvent::Underrun { .. }))
                .count()
        };
        assert_eq!((underruns(&ev), control.prerolls()), (1, 1), "{case}");

        // The seek applies: one pre-roll, sound, no further underrun.
        let mut l = Vec::new();
        for _ in 0..40 {
            fa.service();
            calls += heap_calls(|| out.render_into(&mut buf));
            l.extend(left(&buf));
        }
        assert_eq!(calls, 0, "{case}: the render callback touched the heap");
        let ev = drain(&mut events);
        assert_eq!((underruns(&ev), control.prerolls()), (0, 2), "{case}");
        let done = ev
            .iter()
            .filter(|e| matches!(e, EngineEvent::SeekDone { .. }))
            .count();
        assert_eq!(done, 1, "{case}: {ev:?}");
        for (k, w) in l[2_048..].chunks(512).enumerate() {
            let rms = (w.iter().map(|v| v * v).sum::<f32>() / w.len() as f32).sqrt();
            assert!((rms - 0.354).abs() < 0.04, "{case}: rms {rms} in block {k}");
        }
    }
}

#[test]
fn cancel_calls_back_a_stamped_handover() {
    let (engine, mut events, mut out) = engine();
    let (a, mut fa) = source(RATE as usize, None, dc());
    let (b, mut fb) = source(RATE as usize, None, dc());
    engine.load(DeckId::A, a).unwrap();
    engine.load(DeckId::B, b).unwrap();
    let start = DeckCmd::Start { ramp: false };
    engine.send(DeckId::A, At::Now, start).unwrap();
    let fade = |to| DeckCmd::Fade {
        to,
        frames: 0,
        curve: Curve::Linear,
    };
    engine.send(DeckId::A, At::Sample(2000), fade(0.0)).unwrap();
    engine.send(DeckId::B, At::Sample(2000), start).unwrap();
    render(&mut out, &mut [&mut fa, &mut fb], 1000, 250);
    engine.send(DeckId::B, At::Now, DeckCmd::Cancel).unwrap();
    let l = left(&render(&mut out, &mut [&mut fa, &mut fb], 2000, 250));
    // A's fade still applied, B did not start
    assert_eq!((l[999], l[1000], l[1999]), (1.0, 0.0, 0.0));
    let started = |e: &EngineEvent| {
        matches!(
            e,
            EngineEvent::Started {
                deck: DeckId::B,
                ..
            }
        )
    };
    assert!(!drain(&mut events).iter().any(started));
    // what is sent after it counts
    engine.send(DeckId::B, At::Sample(3500), start).unwrap();
    let l = left(&render(&mut out, &mut [&mut fa, &mut fb], 1000, 250));
    assert_eq!((l[499], l[500]), (0.0, 1.0));
}
