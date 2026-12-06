//! Decoding, resampling, the stretch stage and the gapless boundary (task C3).
//!
//! The fixtures in `tests/fixtures/` are one-second sines (see the README
//! there). Every test plays them through the real engine and an
//! `OfflineOutput`, so decode, trim, resampling and the deck all run.

use std::fs::File;
use std::io::Cursor;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use tagave_engine::{
    At, CpalOutput, DeckCmd, DeckId, DeckSource, Engine, EngineEvent, EventRx, OfflineOutput,
    SourceInfo, Stretch, list_outputs, open_source, supported,
};

const RATE: u32 = 48_000;

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

fn open(name: &str, rate: u32) -> (DeckSource, SourceInfo) {
    open_with(name, rate, 4.0)
}

fn open_with(name: &str, rate: u32, read_ahead_s: f32) -> (DeckSource, SourceInfo) {
    let file = File::open(fixture(name)).expect("fixture exists");
    let ext = name.rsplit('.').next().unwrap_or("");
    open_source(Box::new(file), ext, rate, read_ahead_s).unwrap_or_else(|e| panic!("{name}: {e}"))
}

/// Waits until the decoder has written `frames` (the fixtures are short, so
/// the whole file fits in the read-ahead).
fn wait_ready(src: &DeckSource, frames: usize) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while src.buffered_frames() < frames {
        assert!(Instant::now() < deadline, "the decoder stalled");
        std::thread::sleep(Duration::from_millis(2));
    }
    // Let the end mark follow the last samples.
    std::thread::sleep(Duration::from_millis(20));
}

fn drain(events: &mut EventRx) -> Vec<EngineEvent> {
    std::iter::from_fn(|| events.try_recv()).collect()
}

fn left(buf: &[f32]) -> Vec<f32> {
    buf.iter().step_by(2).copied().collect()
}

fn rms(s: &[f32]) -> f32 {
    (s.iter().map(|v| v * v).sum::<f32>() / s.len().max(1) as f32).sqrt()
}

/// Rising zero crossings per second.
fn frequency(s: &[f32], rate: u32) -> f64 {
    let crossings = s.windows(2).filter(|w| w[0] < 0.0 && w[1] >= 0.0).count();
    crossings as f64 * f64::from(rate) / s.len() as f64
}

fn max_step(s: &[f32]) -> f32 {
    s.windows(2)
        .map(|w| (w[1] - w[0]).abs())
        .fold(0.0, f32::max)
}

/// Plays a fixture to its end on deck A; returns the output and the played
/// frame count (`Ended.at - Started.at`).
fn play(name: &str) -> (Vec<f32>, SourceInfo, u64) {
    let mut out = OfflineOutput::new(RATE);
    let (engine, mut events) = Engine::new(Box::new(out.clone())).expect("engine opens");
    let (src, info) = open(name, RATE);
    wait_ready(&src, 47_000);
    engine.load(DeckId::A, src).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    let mut buf = Vec::new();
    let mut ev = Vec::new();
    for _ in 0..200 {
        buf.extend(out.render(1024));
        ev.extend(drain(&mut events));
        if ev.iter().any(|e| matches!(e, EngineEvent::Ended { .. })) {
            break;
        }
    }
    let started = ev.iter().find_map(|e| match e {
        EngineEvent::Started { at, .. } => Some(*at),
        _ => None,
    });
    let ended = ev.iter().find_map(|e| match e {
        EngineEvent::Ended { at, .. } => Some(*at),
        _ => None,
    });
    assert!(
        !ev.iter().any(|e| matches!(e, EngineEvent::Underrun { .. })),
        "{name}: underrun {ev:?}"
    );
    let (Some(s), Some(e)) = (started, ended) else {
        panic!("{name}: no start or end: {ev:?}");
    };
    (buf, info, e - s)
}

#[test]
fn fixtures_decode_to_expected_length() {
    for name in [
        "sine.flac",
        "sine.wav",
        "sine.mp3",
        "sine-alac.m4a",
        "sine-aac.m4a",
        "sine.opus",
    ] {
        let (buf, info, frames) = play(name);
        assert!(
            frames.abs_diff(48_000) <= 1,
            "{name}: {frames} frames at 48 kHz ({info:?})"
        );
        let l = left(&buf[..48_000 * 2]);
        let level = rms(&l[1000..47_000]);
        assert!(level > 0.05, "{name}: rms {level}");
        let f = frequency(&l[1000..47_000], RATE);
        assert!((f - 1000.0).abs() < 10.0, "{name}: {f} Hz");
    }
}

#[test]
fn itunsmpb_removes_delay_and_padding() {
    let (buf, info, frames) = play("sine-aac.m4a");
    assert_eq!(info.codec, "aac");
    assert_eq!(info.rate, 44_100);
    assert_eq!((info.delay, info.padding), (2112, 892), "{info:?}");
    assert_eq!(info.frames, Some(44_100));
    assert!(frames.abs_diff(48_000) <= 1, "{frames}");
    let l = left(&buf);
    // The sine starts on the first frame and runs to the last: no priming
    // silence at the start, no padding at the end.
    assert!(rms(&l[..480]) > 0.05, "head {}", rms(&l[..480]));
    assert!(
        rms(&l[47_520..48_000]) > 0.05,
        "tail {}",
        rms(&l[47_520..48_000])
    );
}

#[test]
fn opus_decodes_through_libopus() {
    let (buf, info, frames) = play("sine.opus");
    assert_eq!(info.codec, "opus");
    assert_eq!(info.rate, 48_000);
    assert!(frames.abs_diff(48_000) <= 1, "{frames}");
    let f = frequency(&left(&buf)[1000..47_000], RATE);
    assert!((f - 1000.0).abs() < 10.0, "{f} Hz");
}

#[test]
fn supported_codecs() {
    assert!(!supported("wavpack"));
    for codec in ["flac", "mp3", "aac", "alac", "opus", "vorbis", "wav", "pcm"] {
        assert!(supported(codec), "{codec}");
    }
    assert!(supported("FLAC"), "case-insensitive");
}

#[test]
fn unsupported_input_is_an_error() {
    let junk = Cursor::new(vec![0x42u8; 4096]);
    assert!(open_source(Box::new(junk), "", RATE, 1.0).is_err());
}

// ---------------------------------------------------------------------------
// Seeking through the decoder

/// A 32-bit float WAV whose left channel is `frame / 100_000`.
fn ramp_wav(rate: u32, frames: u32) -> Vec<u8> {
    let data_len = frames * 8;
    let mut w = Vec::new();
    w.extend(b"RIFF");
    w.extend((36 + data_len).to_le_bytes());
    w.extend(b"WAVEfmt ");
    w.extend(16u32.to_le_bytes());
    w.extend(3u16.to_le_bytes()); // IEEE float
    w.extend(2u16.to_le_bytes());
    w.extend(rate.to_le_bytes());
    w.extend((rate * 8).to_le_bytes());
    w.extend(8u16.to_le_bytes());
    w.extend(32u16.to_le_bytes());
    w.extend(b"data");
    w.extend(data_len.to_le_bytes());
    for i in 0..frames {
        w.extend((i as f32 / 100_000.0).to_le_bytes());
        w.extend(0.5f32.to_le_bytes());
    }
    w
}

/// Plays a ramp source, seeks to output frame `target` at frame 4800 and
/// returns the left channel (scaled back to source frames) and the events.
fn seek_ramp(src_rate: u32) -> (Vec<f64>, Vec<EngineEvent>) {
    let mut out = OfflineOutput::new(RATE);
    let (engine, mut events) = Engine::new(Box::new(out.clone())).unwrap();
    let wav = ramp_wav(src_rate, 2 * src_rate);
    let (src, info) = open_source(Box::new(Cursor::new(wav)), "wav", RATE, 4.0).unwrap();
    assert_eq!(info.rate, src_rate);
    wait_ready(&src, 20_000);
    engine.load(DeckId::A, src).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(DeckId::A, At::Sample(4800), DeckCmd::Seek { frame: 60_000 })
        .unwrap();
    let mut buf = Vec::new();
    // Roughly real time (512 frames are 10.7 ms): the decoder refills
    // after the seek while the deck ramps out; debug builds resample slowly.
    for _ in 0..30 {
        buf.extend(out.render(512));
        std::thread::sleep(Duration::from_millis(10));
    }
    let l = left(&buf)
        .iter()
        .map(|&v| f64::from(v) * 100_000.0)
        .collect();
    (l, drain(&mut events))
}

#[test]
fn seek_refills_from_the_new_position() {
    let (l, ev) = seek_ramp(RATE);
    assert!(ev.contains(&EngineEvent::SeekDone {
        deck: DeckId::A,
        generation: 1
    }));
    assert!(
        !ev.iter().any(|e| matches!(e, EngineEvent::Underrun { .. })),
        "{ev:?}"
    );
    // Before the seek: frame k plays source frame k.
    assert!((l[1000] - 1000.0).abs() < 0.01, "{}", l[1000]);
    // Well after it (ramp out and in done): source frames from 60 000 on,
    // one per output frame.
    let end = l.len() - 1;
    assert!(
        l[end] > 60_000.0 && l[end] < 60_000.0 + (end - 4800) as f64,
        "{}",
        l[end]
    );
    for k in end - 2000..end {
        assert!((l[k + 1] - l[k] - 1.0).abs() < 0.01, "frame {k}");
    }
}

#[test]
fn seek_with_resampling_lands_on_the_right_frame() {
    // 44.1 kHz source at a 48 kHz output: output frame n is source frame
    // n · 44100 / 48000, and the ramp stays straight across the seek.
    let (l, ev) = seek_ramp(44_100);
    assert!(ev.contains(&EngineEvent::SeekDone {
        deck: DeckId::A,
        generation: 1
    }));
    assert!(
        !ev.iter().any(|e| matches!(e, EngineEvent::Underrun { .. })),
        "{ev:?}"
    );
    let step = 44_100.0 / 48_000.0;
    assert!((l[1000] - 1000.0 * step).abs() < 0.05, "{}", l[1000]);
    let end = l.len() - 1;
    // The values are f32 near 0.6 (1e-5 per frame): the resampler's f32
    // noise floor (about -125 dB) shows as a few hundredths of a frame.
    for k in end - 2000..end {
        assert!(
            (l[k + 1] - l[k] - step).abs() < 0.1,
            "frame {k}: {:?}",
            &l[k - 3..k + 4]
        );
    }
    let target = 60_000.0 * step;
    assert!(l[end] > target && l[end] < target + (end - 4800) as f64 * step);
}

/// Rising zero crossings of `l` in `range`, at fractional frame positions.
fn crossings(l: &[f32], range: std::ops::Range<usize>) -> Vec<f64> {
    range
        .filter(|&k| l[k] < 0.0 && l[k + 1] >= 0.0)
        .map(|k| k as f64 + f64::from(l[k]) / f64::from(l[k] - l[k + 1]))
        .collect()
}

#[test]
fn seek_lands_in_phase_in_every_format() {
    // A 1 kHz sine starting at phase 0 crosses zero upwards on every 48th
    // frame at 48 kHz. After a seek to frame 24 000, the last position event
    // says which source frame plays when; the crossings around it must still
    // fall on multiples of 48. A seek that lands a few frames off (a delay
    // counted twice, or not at all) moves them.
    //
    // With 4 s of read-ahead the decoder has read the whole file before the
    // seek (the reader is at its end and must be reopened); with 0.2 s it
    // seeks from the middle.
    for (read_ahead, ready) in [(4.0, 47_000), (0.2, 6_000)] {
        for name in [
            "sine.flac",
            "sine.wav",
            "sine.mp3",
            "sine-alac.m4a",
            "sine-aac.m4a",
            "sine.opus",
        ] {
            let mut out = OfflineOutput::new(RATE);
            let (engine, mut events) = Engine::new(Box::new(out.clone())).unwrap();
            let (src, _) = open_with(name, RATE, read_ahead);
            wait_ready(&src, ready);
            engine.load(DeckId::A, src).unwrap();
            engine
                .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
                .unwrap();
            engine
                .send(DeckId::A, At::Sample(4800), DeckCmd::Seek { frame: 24_000 })
                .unwrap();
            let mut buf = Vec::new();
            for _ in 0..30 {
                buf.extend(out.render(512));
                std::thread::sleep(Duration::from_millis(10));
            }
            let ev = drain(&mut events);
            assert!(
                ev.contains(&EngineEvent::SeekDone {
                    deck: DeckId::A,
                    generation: 1
                }),
                "{name}: {ev:?}"
            );
            let (frame, at) = ev
                .iter()
                .filter_map(|e| match e {
                    EngineEvent::Position { frame, at, .. } => Some((*frame, *at)),
                    _ => None,
                })
                .next_back()
                .expect("positions");
            assert!(frame > 24_000 + 2000, "{name}: position {frame}");
            let l = left(&buf);
            let at = at as usize;
            let xs = crossings(&l, at - 2000..at - 1);
            assert!(xs.len() > 30, "{name}: {} crossings", xs.len());
            for x in xs {
                let source = frame as f64 - (at as f64 - x);
                let off = (source / 48.0).round() * 48.0 - source;
                assert!(
                    off.abs() < 0.5,
                    "{name} ({read_ahead} s): crossing {off:.2} frames off"
                );
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Stretch

#[test]
fn stretch_at_one_is_bit_identical_and_delayed() {
    let mut s = Stretch::new(RATE);
    let lat = s.latency_frames();
    assert!(lat > 0, "the stretcher has latency");
    let n = lat * 3 + 777;
    let input: Vec<f32> = (0..n * 2)
        .map(|i| ((i as f32 * 0.37).sin() * 0.9) + (i % 7) as f32 * 1e-3)
        .collect();
    let mut output = vec![1.0f32; n * 2];
    for (inp, out) in input.chunks(512 * 2).zip(output.chunks_mut(512 * 2)) {
        s.process(inp, out, 1.0);
    }
    assert!(
        output[..lat * 2].iter().all(|&v| v == 0.0),
        "leading silence"
    );
    for k in 0..(n - lat) * 2 {
        assert_eq!(
            output[lat * 2 + k].to_bits(),
            input[k].to_bits(),
            "sample {k}"
        );
    }
}

#[test]
fn stretch_keeps_pitch() {
    let mut s = Stretch::new(RATE);
    let ratio = 1.03;
    let sine =
        |i: usize| (i as f64 * 1000.0 * std::f64::consts::TAU / f64::from(RATE)).sin() as f32 * 0.5;
    let mut read = 0usize;
    let mut frac = 0.0f64;
    let mut out = Vec::new();
    let mut block_out = vec![0.0f32; 512 * 2];
    for _ in 0..(RATE as usize * 2 / 512) {
        let want = frac + 512.0 * ratio;
        let need = want.floor() as usize;
        frac = want - need as f64;
        let input: Vec<f32> = (read..read + need)
            .flat_map(|i| [sine(i), sine(i)])
            .collect();
        read += need;
        s.process(&input, &mut block_out, ratio);
        out.extend_from_slice(&block_out);
    }
    let l = left(&out);
    let settled = &l[s.latency_frames() * 2..];
    let f = frequency(settled, RATE);
    assert!((f - 1000.0).abs() <= 10.0, "{f} Hz at ratio {ratio}");
    assert!(
        (read as f64 / l.len() as f64 - ratio).abs() < 1e-3,
        "consumed {read}"
    );
}

#[test]
fn deck_at_rate_one_after_stretching_stays_aligned() {
    // Playing in stretch mode, a return to exactly 1.0 does not ramp out: the
    // stretcher's delayed bypass takes over at the same latency.
    let mut out = OfflineOutput::new(RATE);
    let (engine, _events) = Engine::new(Box::new(out.clone())).unwrap();
    let wav = ramp_wav(RATE, 3 * RATE);
    let (src, _) = open_source(Box::new(Cursor::new(wav)), "wav", RATE, 4.0).unwrap();
    wait_ready(&src, 100_000);
    engine.load(DeckId::A, src).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Rate { ratio: 1.01 })
        .unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(DeckId::A, At::Sample(24_000), DeckCmd::Rate { ratio: 1.0 })
        .unwrap();
    let mut buf = Vec::new();
    for _ in 0..90 {
        buf.extend(out.render(512));
    }
    // The right channel is a constant 0.5: a ramp-out would dip it.
    let r: Vec<f32> = buf.iter().skip(1).step_by(2).copied().collect();
    let lat = Stretch::new(RATE).latency_frames();
    let dip = r[lat + 2000..].iter().fold(1.0f32, |m, &v| m.min(v));
    assert!(dip > 0.45, "the deck ramped around the switch: {dip}");
    // After the switch the output is the source, delayed and bit-exact.
    let l = left(&buf);
    let end = l.len() - 1;
    for k in end - 2000..end {
        let d = f64::from(l[k + 1]) * 100_000.0 - f64::from(l[k]) * 100_000.0;
        assert!((d - 1.0).abs() < 0.01, "frame {k}: step {d}");
    }
}

// ---------------------------------------------------------------------------
// Gapless

/// Plays two tracks back to back on decks A and B (B stamped on the frame
/// after A's last) and returns the left channel, the boundary frame and the
/// first track's info.
fn back_to_back(first: &str, second: &str) -> (Vec<f32>, usize, SourceInfo) {
    let mut out = OfflineOutput::new(RATE);
    let (engine, mut events) = Engine::new(Box::new(out.clone())).unwrap();
    let (a, ia) = open(first, RATE);
    let (b, ib) = open(second, RATE);
    assert_eq!(ia.frames, Some(44_100), "{ia:?}");
    assert_eq!(ib.frames, Some(44_100), "{ib:?}");
    let end_a = ia.output_frames(RATE).expect("known length");
    assert_eq!(end_a, 48_000);
    wait_ready(&a, 47_000);
    wait_ready(&b, 47_000);
    engine.load(DeckId::A, a).unwrap();
    engine.load(DeckId::B, b).unwrap();
    engine
        .send(DeckId::A, At::Sample(0), DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(DeckId::B, At::Sample(end_a), DeckCmd::Start { ramp: false })
        .unwrap();
    let mut buf = Vec::new();
    for _ in 0..100 {
        buf.extend(out.render(1024));
    }
    let ev = drain(&mut events);
    assert!(
        ev.contains(&EngineEvent::Ended {
            deck: DeckId::A,
            at: end_a
        }),
        "{ev:?}"
    );
    assert!(
        !ev.iter().any(|e| matches!(e, EngineEvent::Underrun { .. })),
        "{ev:?}"
    );
    (left(&buf), end_a as usize, ia)
}

/// The largest step across the join, the sine's own largest step, and the
/// level around the join relative to the steady level.
fn join(l: &[f32], at: usize) -> (f32, f32, f32) {
    let own = max_step(&l[10_000..40_000]);
    let boundary = max_step(&l[at - 64..at + 64]);
    let level = rms(&l[at - 480..at + 480]) / rms(&l[10_000..40_000]);
    (boundary, own, level)
}

#[test]
fn gapless_m4a_boundary_is_continuous() {
    // Two ALAC tracks cut from one 440 Hz sine at 44.1 kHz, each with the
    // encoder's iTunSMPB (padding 956), decoded, trimmed, resampled to 48 kHz
    // and played back to back on two decks. Lossless, so the join must be as
    // smooth as the sine itself.
    let (l, at, info) = back_to_back("gapless-alac-1.m4a", "gapless-alac-2.m4a");
    assert_eq!((info.codec.as_str(), info.padding), ("alac", 956));
    let (boundary, own, level) = join(&l, at);
    assert!(
        boundary <= own * 1.02,
        "boundary step {boundary} vs the sine's own {own}"
    );
    assert!((level - 1.0).abs() < 0.01, "level at the join {level}");
}

#[test]
fn gapless_aac_boundary_has_no_gap() {
    // The same cut in AAC (delay 2112, padding 892 from iTunSMPB). AAC is
    // lossy and each track was encoded from silence, so the first
    // milliseconds of the second track carry coding error (measured: a
    // 0.7-frame phase wobble over its first 100 frames, back to 0.1 after).
    // The join is held to 2.5 times the sine's own step. A missed trim is
    // far worse: 2112 frames of priming silence, or 892 frames of padding
    // under the next track.
    let (l, at, info) = back_to_back("gapless-aac-1.m4a", "gapless-aac-2.m4a");
    assert_eq!((info.delay, info.padding), (2112, 892));
    let (boundary, own, level) = join(&l, at);
    assert!(
        boundary <= own * 2.5,
        "boundary step {boundary} vs the sine's own {own}"
    );
    assert!((level - 1.0).abs() < 0.05, "level at the join {level}");
}

// ---------------------------------------------------------------------------
// Device output: not in CI (no device). Run by hand:
//   cargo test -p tagave-engine --test decode -- --ignored cpal_plays_a_tone

#[test]
#[ignore = "needs an audio device and plays sound"]
fn cpal_plays_a_tone() {
    println!("outputs: {:?}", list_outputs());
    let (engine, mut events) = Engine::new(Box::new(CpalOutput::new(None))).expect("device");
    let (src, info) = open("sine.flac", engine.rate());
    println!("{info:?} at {} Hz", engine.rate());
    engine.load(DeckId::A, src).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: true })
        .unwrap();
    std::thread::sleep(Duration::from_millis(1300));
    let ev = drain(&mut events);
    assert!(
        ev.iter().any(|e| matches!(e, EngineEvent::Ended { .. })),
        "{ev:?}"
    );
}
