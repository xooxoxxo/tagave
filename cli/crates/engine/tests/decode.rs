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
    At, CpalOutput, DeckCmd, DeckId, DeckSource, DecodeError, Engine, EngineEvent, EventRx,
    OfflineOutput, SeekControl, SourceInfo, Stretch, list_outputs, open_source, supported,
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

/// Waits until all of a short fixture is decoded, its end mark included.
fn wait_whole(src: &DeckSource) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !src.control().ended() {
        assert!(Instant::now() < deadline, "the decoder stalled");
        std::thread::sleep(Duration::from_millis(2));
    }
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
    wait_whole(&src);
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
fn edit_list_trims_aac_without_itunsmpb() {
    // ffmpeg's AAC: no iTunSMPB, an edit list (media_time 1024, one second).
    let (buf, info, frames) = play("gapless-aac-elst-1.m4a");
    assert_eq!(info.codec, "aac");
    assert_eq!((info.delay, info.padding), (1024, 956), "{info:?}");
    assert_eq!(info.frames, Some(44_100));
    assert!(frames.abs_diff(48_000) <= 1, "{frames}");
    let l = left(&buf);
    assert!(rms(&l[..480]) > 0.05, "head {}", rms(&l[..480]));
    assert!(rms(&l[47_520..48_000]) > 0.05, "tail");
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
    for codec in [
        "flac",
        "mp3",
        "aac",
        "alac",
        "opus",
        "vorbis",
        "pcm",
        "pcm_s24le",
    ] {
        assert!(supported(codec), "{codec}");
    }
    // Codec names only: a container says nothing about what is inside.
    for container in ["wav", "m4a", "mp4", "ogg", "oga"] {
        assert!(!supported(container), "{container}");
    }
    assert!(supported("FLAC"), "case-insensitive");
}

#[test]
fn unsupported_input_is_an_error() {
    let junk = Cursor::new(vec![0x42u8; 4096]);
    assert!(open_source(Box::new(junk), "", RATE, 1.0).is_err());
}

/// Buffers grow with the rate, and with the output's rate over it.
#[test]
fn a_sample_rate_that_no_music_has_is_an_error() {
    for (rate, opens) in [
        (1u32, false),
        (3_999, false),
        (4_000, true),
        (768_000, true),
        (768_001, false),
        (4_000_000_000, false),
    ] {
        let mut wav = ramp_wav(RATE, 100);
        wav[24..28].copy_from_slice(&rate.to_le_bytes());
        let opened = open_source(Box::new(Cursor::new(wav)), "wav", RATE, 1.0);
        let opened = match opened {
            Ok((_, info)) => Ok(info.rate),
            Err(DecodeError::Unsupported(why)) => Err(why),
            Err(err) => panic!("{rate}: {err}"),
        };
        assert_eq!(opened.is_ok(), opens, "{rate}: {opened:?}");
    }
}

/// A file that makes its decoder panic after `left` bytes.
struct Panics {
    file: Cursor<Vec<u8>>,
    left: usize,
}

impl std::io::Read for Panics {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.file.read(buf)?;
        assert!(n <= self.left, "a decoder that panics (wanted by a test)");
        self.left -= n;
        Ok(n)
    }
}

impl std::io::Seek for Panics {
    fn seek(&mut self, to: std::io::SeekFrom) -> std::io::Result<u64> {
        self.file.seek(to)
    }
}

impl symphonia::core::io::MediaSource for Panics {
    fn is_seekable(&self) -> bool {
        true
    }
    fn byte_len(&self) -> Option<u64> {
        None
    }
}

/// Renders until `done` likes an event, for at most 10 s.
fn render_until(
    out: &mut OfflineOutput,
    events: &mut EventRx,
    done: impl Fn(&EngineEvent) -> bool,
) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !drain(events).iter().any(&done) {
        assert!(Instant::now() < deadline, "the event never came");
        out.render(1024);
        std::thread::sleep(Duration::from_millis(1));
    }
}

#[test]
fn a_decoder_that_panics_ends_the_track() {
    for src_rate in [RATE, 44_100] {
        let mut out = OfflineOutput::new(RATE);
        let (engine, mut events) = Engine::new(Box::new(out.clone())).unwrap();
        let reader = Panics {
            file: Cursor::new(ramp_wav(src_rate, 5 * src_rate)),
            left: 1_000_000,
        };
        let (src, _) = open_source(Box::new(reader), "wav", RATE, 0.5).unwrap();
        engine.load(DeckId::A, src).unwrap();
        let start = DeckCmd::Start { ramp: false };
        engine.send(DeckId::A, At::Now, start).unwrap();
        render_until(&mut out, &mut events, |e| {
            matches!(e, EngineEvent::Ended { .. })
        });
        // and it still answers a seek
        let seek = DeckCmd::Seek { frame: 100 };
        engine.send(DeckId::A, At::Now, seek).unwrap();
        let start = DeckCmd::Start { ramp: false };
        engine.send(DeckId::A, At::Now, start).unwrap();
        render_until(&mut out, &mut events, |e| {
            matches!(e, EngineEvent::SeekFailed { .. })
        });
    }
}

#[test]
fn a_panic_while_opening_is_an_error() {
    let reader = Panics {
        file: Cursor::new(ramp_wav(RATE, RATE)),
        left: 0,
    };
    assert!(open_source(Box::new(reader), "wav", RATE, 1.0).is_err());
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

/// Renders 15 360 frames around a seek stamped at 4800: up to the end of its
/// ramp-out (5280), then the rest once the decoder has written all of it
/// for the new position. The offline output stands still meanwhile, so the
/// result does not depend on how fast the decoder runs.
fn render_seek(out: &mut OfflineOutput, control: &SeekControl) -> Vec<f32> {
    let mut buf = out.render(5280);
    let deadline = Instant::now() + Duration::from_secs(30);
    while control.written() < 15_360 - 5280 {
        assert!(Instant::now() < deadline, "the decoder stalled");
        std::thread::sleep(Duration::from_millis(2));
    }
    for _ in 0..20 {
        buf.extend(out.render(504));
    }
    buf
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
    let control = src.control();
    engine.load(DeckId::A, src).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(DeckId::A, At::Sample(4800), DeckCmd::Seek { frame: 60_000 })
        .unwrap();
    let buf = render_seek(&mut out, &control);
    let l = left(&buf)
        .iter()
        .map(|&v| f64::from(v) * 100_000.0)
        .collect();
    (l, drain(&mut events))
}

/// A reader that cannot seek (a pipe, a plain HTTP stream).
struct Pipe(Cursor<Vec<u8>>);

impl std::io::Read for Pipe {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.0.read(buf)
    }
}

impl std::io::Seek for Pipe {
    fn seek(&mut self, _: std::io::SeekFrom) -> std::io::Result<u64> {
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "a pipe cannot seek",
        ))
    }
}

impl symphonia::core::io::MediaSource for Pipe {
    fn is_seekable(&self) -> bool {
        false
    }
    fn byte_len(&self) -> Option<u64> {
        None
    }
}

#[test]
fn a_seek_on_a_pipe_fails_visibly() {
    let mut out = OfflineOutput::new(RATE);
    let (engine, mut events) = Engine::new(Box::new(out.clone())).unwrap();
    let wav = ramp_wav(RATE, 2 * RATE);
    let (src, info) = open_source(Box::new(Pipe(Cursor::new(wav))), "wav", RATE, 4.0).unwrap();
    assert!(!info.seekable, "{info:?}");
    wait_ready(&src, 20_000);
    engine.load(DeckId::A, src).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(DeckId::A, At::Sample(4800), DeckCmd::Seek { frame: 2_000 })
        .unwrap();
    let mut ev = Vec::new();
    for _ in 0..40 {
        out.render(512);
        ev.extend(drain(&mut events));
        std::thread::sleep(Duration::from_millis(5));
    }
    let failed = ev.iter().position(|e| {
        *e == EngineEvent::SeekFailed {
            deck: DeckId::A,
            generation: 1,
        }
    });
    let ended = ev.iter().position(|e| {
        matches!(
            e,
            EngineEvent::Ended {
                deck: DeckId::A,
                ..
            }
        )
    });
    assert!(
        matches!((failed, ended), (Some(f), Some(e)) if f < e),
        "{ev:?}"
    );
    assert!(
        !ev.iter().any(|e| matches!(e, EngineEvent::SeekDone { .. })),
        "{ev:?}"
    );
}

#[test]
fn files_are_seekable() {
    let (_, info) = open("sine.flac", RATE);
    assert!(info.seekable);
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

/// Seeks the 1 kHz `name` to frame 24 000 and returns the error of each
/// 48-frame cycle from the new position on, against the sine at its steady
/// level, relative to that level. The first ten cycles are the ramp-in.
fn seek_error_profile(name: &str) -> Vec<f64> {
    let mut out = OfflineOutput::new(RATE);
    let (engine, mut events) = Engine::new(Box::new(out.clone())).unwrap();
    let (src, _) = open_with(name, RATE, 4.0);
    wait_whole(&src);
    let control = src.control();
    engine.load(DeckId::A, src).unwrap();
    engine
        .send(DeckId::A, At::Now, DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(DeckId::A, At::Sample(4800), DeckCmd::Seek { frame: 24_000 })
        .unwrap();
    let buf = render_seek(&mut out, &control);
    let l = left(&buf);
    // Where source frame 24 000 played, from the last position event.
    let (frame, at) = drain(&mut events)
        .iter()
        .filter_map(|e| match e {
            EngineEvent::Position { frame, at, .. } => Some((*frame, *at)),
            _ => None,
        })
        .next_back()
        .expect("positions");
    let start = (at - (frame - 24_000)) as usize;
    let w = std::f64::consts::TAU * 1000.0 / f64::from(RATE);
    let amp = f64::from(l[1000..4000].iter().fold(0.0f32, |m, v| m.max(v.abs())));
    (0..40)
        .map(|c| {
            let a = start + c * 48;
            let e: f64 = (a..a + 48)
                .map(|k| {
                    let src = 24_000.0 + (k - start) as f64;
                    (f64::from(l[k]) - amp * (src * w).sin()).powi(2)
                })
                .sum();
            (e / 48.0).sqrt() / amp
        })
        .collect()
}

#[test]
fn the_first_frames_after_a_seek_are_clean() {
    // AAC needs the packet before the target for its overlap, Opus 80 ms of
    // pre-roll (RFC 7845): without them the first frames after a seek come
    // out wrong. The deck ramps in over 10 ms after a seek, which hides
    // part of that, so each format is compared with lossless FLAC through
    // the same seek: within 0.04 of its error per cycle during the ramp,
    // and under 0.06 (coding noise) after it. Measured without the
    // pre-roll, AAC is 0.11 worse during the ramp.
    let flac = seek_error_profile("sine.flac");
    for name in ["sine-aac.m4a", "sine.opus", "sine.mp3"] {
        let e = seek_error_profile(name);
        for c in 0..10 {
            assert!(
                e[c] - flac[c] <= 0.04,
                "{name}: cycle {c} error {:.3} vs FLAC {:.3}",
                e[c],
                flac[c]
            );
        }
        let worst = e[10..].iter().fold(0.0f64, |m, v| m.max(*v));
        assert!(worst <= 0.06, "{name}: error {worst:.3} after the ramp");
    }
}

// ---------------------------------------------------------------------------
// Stretch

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
        s.process(&input, &mut block_out);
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

/// A float stereo WAV of `frames` frames from `f(frame) -> (left, right)`.
fn wav_of(rate: u32, frames: u32, f: impl Fn(u32) -> (f32, f32)) -> Vec<u8> {
    let mut w = ramp_wav(rate, frames);
    let head = w.len() - frames as usize * 8;
    for i in 0..frames {
        let (l, r) = f(i);
        let at = head + i as usize * 8;
        w[at..at + 4].copy_from_slice(&l.to_le_bytes());
        w[at + 4..at + 8].copy_from_slice(&r.to_le_bytes());
    }
    w
}

/// Channel `ramp` (0 left, 1 right) holds frame/1e5, the other `other`.
fn ramp_on(rate: u32, frames: u32, ramp: usize, other: f32) -> Vec<u8> {
    wav_of(rate, frames, |i| {
        let v = i as f32 / 100_000.0;
        if ramp == 0 { (v, other) } else { (other, v) }
    })
}

/// A 1 kHz carrier whose level steps between 0.1 and 0.5 every 2400 frames
/// (raised-cosine edges of 240 frames); rising edges are centred on
/// multiples of 4800.
fn steps(i: u32) -> f32 {
    let p = f64::from(i % 4800);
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
    (level * (f64::from(i) * std::f64::consts::TAU * 1000.0 / 48_000.0).sin()) as f32
}

/// Output frames where the level of `s` rises through 0.3 (96-frame RMS).
fn rises(s: &[f32]) -> Vec<f64> {
    let env: Vec<f64> = (0..s.len().saturating_sub(96))
        .map(|k| {
            let e: f64 = s[k..k + 96].iter().map(|v| f64::from(*v).powi(2)).sum();
            (e / 96.0).sqrt() * std::f64::consts::SQRT_2
        })
        .collect();
    env.windows(2)
        .enumerate()
        .filter(|(_, w)| w[0] < 0.3 && w[1] >= 0.3)
        .map(|(k, _)| k as f64 + 48.0)
        .collect()
}

/// How far (source frames) each level edge in `s` is from its source edge,
/// when output frame `start + k` plays source frame `k · ratio`.
fn edge_offsets(s: &[f32], start: usize, ratio: f64) -> Vec<f64> {
    rises(&s[start..])
        .into_iter()
        .map(|x| {
            let src = x * ratio;
            src - (src / 4800.0).round() * 4800.0
        })
        .collect()
}

fn load_wav(engine: &Engine, deck: DeckId, wav: Vec<u8>) {
    let (src, _) = open_source(Box::new(Cursor::new(wav)), "wav", RATE, 4.0).unwrap();
    wait_ready(
        &src,
        100_000
            .min(src.total_frames().unwrap_or(0) as usize)
            .max(20_000),
    );
    engine.load(deck, src).unwrap();
}

/// Channel `ch` scaled back to source frames.
fn frames_of(buf: &[f32], ch: usize) -> Vec<f64> {
    buf.iter()
        .skip(ch)
        .step_by(2)
        .map(|&v| f64::from(v) * 100_000.0)
        .collect()
}

/// The median of `xs`.
fn median(mut xs: Vec<f64>) -> f64 {
    xs.sort_by(f64::total_cmp);
    xs[xs.len() / 2]
}

#[test]
fn rate_change_and_back_is_continuous() {
    // Left: a ramp (source frame / 1e5). Right: a 440 Hz sine at 0.5.
    // Played at 1.0, then 1.05 from output frame 12 000, then 1.0 from
    // 36 000.
    let mut out = OfflineOutput::new(RATE);
    let (engine, mut events) = Engine::new(Box::new(out.clone())).unwrap();
    let sine =
        |i: u32| (f64::from(i) * std::f64::consts::TAU * 440.0 / 48_000.0).sin() as f32 * 0.5;
    load_wav(
        &engine,
        DeckId::A,
        wav_of(RATE, 3 * RATE, |i| (i as f32 / 100_000.0, sine(i))),
    );
    engine
        .send(DeckId::A, At::Sample(0), DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(DeckId::A, At::Sample(12_000), DeckCmd::Rate { ratio: 1.05 })
        .unwrap();
    engine
        .send(DeckId::A, At::Sample(36_000), DeckCmd::Rate { ratio: 1.0 })
        .unwrap();
    let mut buf = Vec::new();
    for _ in 0..100 {
        buf.extend(out.render(512));
    }
    let ev = drain(&mut events);
    assert!(
        !ev.iter().any(|e| matches!(e, EngineEvent::Underrun { .. })),
        "{ev:?}"
    );
    let l = frames_of(&buf, 0);
    let r: Vec<f32> = buf.iter().skip(1).step_by(2).copied().collect();
    let n = l.len();

    // Ramp channel. Direct before the first switch and after the fade back:
    // exactly the source frame. Through stretch mode the vocoder renders
    // the ramp (pure DC and near-DC) as overlapping grains, a sawtooth of
    // up to ±45 frames; the bound on any step is 60 frames (6e-4 of full
    // scale, -64 dBFS): no jump beyond the vocoder's own.
    for (k, v) in l.iter().enumerate().take(12_000) {
        assert!((v - k as f64).abs() < 0.01, "frame {k}: {v}");
    }
    let back = 12_000.0 + 24_000.0 * 1.05 - 36_000.0;
    for (k, v) in l.iter().enumerate().skip(36_000 + 256) {
        assert!((v - (k as f64 + back)).abs() < 0.01, "frame {k}: {v}");
    }
    let worst = (1..n)
        .map(|k| (l[k] - l[k - 1] - 1.0).abs())
        .fold(0.0, f64::max);
    assert!(worst <= 60.0, "ramp step off by {worst} frames");

    // Sine channel: no click and no hole at either switch. The largest
    // sample step stays within 10% of the sine's own at 1.0 (at 1.05 the
    // sine plays 5% fast, so its own steps grow 5%); the level (480-frame
    // RMS) stays within 2 dB.
    let own = max_step(&r[2_000..10_000]);
    let level = rms(&r[2_000..10_000]);
    for at in [12_000usize, 36_000] {
        let step = max_step(&r[at - 512..at + 1024]);
        assert!(step <= own * 1.1, "step {step} at {at} vs {own}");
        for w in (at - 480..at + 1024).step_by(48) {
            let db = 20.0 * (rms(&r[w..w + 480]) / level).log10();
            assert!(db.abs() <= 2.0, "level {db:.2} dB at {w}");
        }
    }
}

#[test]
fn toggling_the_rate_mid_fade_reverses_it_smoothly() {
    // About 24 000 frames at 1.05, long enough for the stretched phase to drift
    // from the source's. Then 1.0 (a 256-frame fade to direct), either left
    // alone or turned around by 1.05 and then 1.0 again while it runs. The
    // weight must turn from where it is, and direct output must take over
    // from a fractional audible frame (.6 at each start) without a jump.
    // Left and right are 440 Hz in quadrature, and the starts fall on four
    // phases of the 109-frame cycle, so a jump of either sign shows.
    let toggles = [
        &[][..],
        &[(100, 1.05), (140, 1.0)],
        &[(200, 1.05), (220, 1.0)],
    ];
    for (toggles, base) in toggles
        .into_iter()
        .flat_map(|t| [36_012, 36_032, 36_072, 36_092].map(|b| (t, b)))
    {
        let mut out = OfflineOutput::new(RATE);
        let (engine, _events) = Engine::new(Box::new(out.clone())).unwrap();
        let wave = |i: u32| {
            let (s, c) = (f64::from(i) * std::f64::consts::TAU * 440.0 / 48_000.0).sin_cos();
            (s as f32 * 0.5, c as f32 * 0.5)
        };
        load_wav(&engine, DeckId::A, wav_of(RATE, 2 * RATE, wave));
        engine
            .send(DeckId::A, At::Sample(0), DeckCmd::Start { ramp: false })
            .unwrap();
        engine
            .send(DeckId::A, At::Sample(12_000), DeckCmd::Rate { ratio: 1.05 })
            .unwrap();
        for &(after, ratio) in [(0, 1.0)].iter().chain(toggles) {
            engine
                .send(DeckId::A, At::Sample(base + after), DeckCmd::Rate { ratio })
                .unwrap();
        }
        let mut buf = Vec::new();
        for _ in 0..80 {
            buf.extend(out.render(512));
        }
        let r: Vec<f32> = buf.iter().skip(1).step_by(2).copied().collect();
        for s in [left(&buf), r] {
            // The bound is the steady state at 1.05, plus 10% for the fade.
            let own = max_step(&s[20_000..34_000]);
            let step = max_step(&s[35_900..37_000]);
            assert!(
                step <= own * 1.1,
                "{base} {toggles:?}: step {step} vs steady {own}"
            );
        }
    }
}

#[test]
fn stretched_and_direct_decks_stay_aligned() {
    // The same level-stepped carrier on deck A (left, at 1.05) and deck B
    // (right, at 1.0), both started at output frame 4800. A's level edges
    // must sit where A's read head says, as B's do: within 1 ms (48
    // frames) of B's offset (the envelope follower's own bias is common).
    let mut out = OfflineOutput::new(RATE);
    let (engine, _events) = Engine::new(Box::new(out.clone())).unwrap();
    load_wav(
        &engine,
        DeckId::A,
        wav_of(RATE, 2 * RATE, |i| (steps(i), 0.0)),
    );
    load_wav(
        &engine,
        DeckId::B,
        wav_of(RATE, 2 * RATE, |i| (0.0, steps(i))),
    );
    engine
        .send(DeckId::A, At::Now, DeckCmd::Rate { ratio: 1.05 })
        .unwrap();
    for d in [DeckId::A, DeckId::B] {
        engine
            .send(d, At::Sample(4800), DeckCmd::Start { ramp: false })
            .unwrap();
    }
    let mut buf = Vec::new();
    for _ in 0..80 {
        buf.extend(out.render(512));
    }
    let a = edge_offsets(&left(&buf), 4800, 1.05);
    let r: Vec<f32> = buf.iter().skip(1).step_by(2).copied().collect();
    let b = edge_offsets(&r, 4800, 1.0);
    assert!(a.len() >= 6 && b.len() >= 6, "{a:?} {b:?}");
    let bias = median(b.clone());
    assert!(bias.abs() <= 16.0, "direct deck edges {b:?}");
    for off in &a {
        assert!(
            (off - bias).abs() <= 48.0,
            "stretched deck edges {a:?} vs {bias}"
        );
    }
}

#[test]
fn stretched_positions_report_the_audible_frame() {
    // At 1.05, every Position event names the frame playing at its time:
    // checked against the level edges heard (each edge is a known source
    // frame), within 1 ms.
    let mut out = OfflineOutput::new(RATE);
    let (engine, mut events) = Engine::new(Box::new(out.clone())).unwrap();
    load_wav(
        &engine,
        DeckId::A,
        wav_of(RATE, 2 * RATE, |i| (steps(i), 0.0)),
    );
    engine
        .send(DeckId::A, At::Now, DeckCmd::Rate { ratio: 1.05 })
        .unwrap();
    engine
        .send(DeckId::A, At::Sample(0), DeckCmd::Start { ramp: false })
        .unwrap();
    let mut buf = Vec::new();
    for _ in 0..80 {
        buf.extend(out.render(512));
    }
    let pos: Vec<(f64, f64)> = drain(&mut events)
        .into_iter()
        .filter_map(|e| match e {
            EngineEvent::Position { frame, at, .. } => Some((at as f64, frame as f64)),
            _ => None,
        })
        .collect();
    assert!(pos.len() >= 5, "{pos:?}");
    let edges = rises(&left(&buf));
    let mut checked = 0;
    for x in edges {
        // The position at output frame x, between the two events around it.
        let Some(w) = pos.windows(2).find(|w| w[0].0 <= x && x < w[1].0) else {
            continue;
        };
        let t = (x - w[0].0) / (w[1].0 - w[0].0);
        let p = w[0].1 + t * (w[1].1 - w[0].1);
        let edge = (p / 4800.0).round() * 4800.0;
        assert!((p - edge).abs() <= 56.0, "edge heard at {x}: position {p}");
        checked += 1;
    }
    assert!(checked >= 4, "{checked} edges checked");
}

#[test]
fn gapless_at_1_05_plays_the_tail_and_ends_on_time() {
    // Deck A plays 24 000 frames of the level-stepped carrier at 1.05; deck
    // B (a ramp on the right) is stamped to start where A should end:
    // 24 000 / 1.05 output frames after A's start.
    let mut out = OfflineOutput::new(RATE);
    let (engine, mut events) = Engine::new(Box::new(out.clone())).unwrap();
    let n = 24_000u32;
    load_wav(&engine, DeckId::A, wav_of(RATE, n, |i| (steps(i), 0.0)));
    load_wav(&engine, DeckId::B, ramp_on(RATE, RATE, 1, 0.0));
    engine
        .send(DeckId::A, At::Now, DeckCmd::Rate { ratio: 1.05 })
        .unwrap();
    let start = 4800u64;
    // Output frame k plays source frame 1.05·k: the last is k < n / 1.05.
    let end = start + (f64::from(n) / 1.05).ceil() as u64;
    engine
        .send(DeckId::A, At::Sample(start), DeckCmd::Start { ramp: false })
        .unwrap();
    engine
        .send(DeckId::B, At::Sample(end), DeckCmd::Start { ramp: false })
        .unwrap();
    let mut buf = Vec::new();
    for _ in 0..80 {
        buf.extend(out.render(512));
    }
    let ev = drain(&mut events);
    let ended = ev
        .iter()
        .find_map(|e| match e {
            EngineEvent::Ended {
                deck: DeckId::A,
                at,
            } => Some(*at),
            _ => None,
        })
        .unwrap_or_else(|| panic!("no end: {ev:?}"));
    assert_eq!(ended, end);
    let b = frames_of(&buf, 1);
    // No tail cut: source frames 21 720..23 880 are the carrier at 0.1, and
    // they play up to the end (the last 120 source frames rise toward 0.3).
    // Nothing of A plays after it.
    let a = left(&buf);
    let e = end as usize;
    let tail = rms(&a[e - 1800..e - 150]) * std::f32::consts::SQRT_2;
    assert!((tail - 0.1).abs() <= 0.02, "level before the end {tail}");
    let last = rms(&a[e - 100..e]) * std::f32::consts::SQRT_2;
    assert!(last >= 0.1, "the end was cut: {last}");
    assert!(
        a[e..e + 2000].iter().all(|v| *v == 0.0),
        "A plays past its end"
    );
    // B starts on its stamp.
    assert_eq!(b[end as usize - 1], 0.0);
    assert!(
        (b[end as usize + 1] - 1.0).abs() < 1e-3,
        "{}",
        b[end as usize + 1]
    );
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
    wait_whole(&a);
    wait_whole(&b);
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
    // Two ALAC tracks cut from one 441.7 Hz sine at 44.1 kHz (not a whole
    // number of cycles per second, so the cut lands mid-cycle), each with
    // the encoder's iTunSMPB (padding 956), decoded, trimmed, resampled to
    // 48 kHz and played back to back on two decks. Lossless, so the join
    // must be as smooth as the sine itself and in phase across it.
    let (l, at, info) = back_to_back("gapless-alac-1.m4a", "gapless-alac-2.m4a");
    assert_eq!((info.codec.as_str(), info.padding), ("alac", 956));
    let (_, lag) = sine_fit(&l, at - 4000..at + 4000);
    assert!(lag.abs() <= 0.05, "lag {lag:.3} frames across the join");
    let (boundary, own, level) = join(&l, at);
    assert!(
        boundary <= own * 1.02,
        "boundary step {boundary} vs the sine's own {own}"
    );
    assert!((level - 1.0).abs() < 0.01, "level at the join {level}");
}

/// Fits the fixtures' 441.7 Hz sine (phase 0 at output frame 0) to
/// `l[range]`: its amplitude and its lag in output frames.
fn sine_fit(l: &[f32], range: std::ops::Range<usize>) -> (f64, f64) {
    let w = std::f64::consts::TAU * 441.7 / f64::from(RATE);
    let (mut ss, mut sc, mut cc, mut ys, mut yc) = (0.0, 0.0, 0.0, 0.0, 0.0);
    for k in range {
        let (s, c) = ((k as f64 * w).sin(), (k as f64 * w).cos());
        let y = f64::from(l[k]);
        ss += s * s;
        sc += s * c;
        cc += c * c;
        ys += y * s;
        yc += y * c;
    }
    let det = ss * cc - sc * sc;
    let a = (ys * cc - yc * sc) / det;
    let b = (yc * ss - ys * sc) / det;
    ((a * a + b * b).sqrt(), b.atan2(a) / w)
}

/// An AAC pair joins in phase: the sine before the join and well after it
/// (past the second track's onset) has the lag of the uncut sine, within a
/// quarter frame; and no 1 ms window around the join drops below half the
/// level. A missed trim shifts the second track by 1024 or 2112 frames
/// (a lag of many frames) or leaves a gap of priming silence.
///
/// The sample steps at the join itself are not bounded tightly: the cut
/// starts the second track mid-cycle (441.7 Hz is not a whole number of
/// cycles per second), and the encoder renders that onset with a few
/// frames of coding error (afconvert: up to 0.018 for 3 frames; ffmpeg's
/// AAC at 44 kb/s: up to 0.04 over the first 100 ms).
fn assert_aac_join(l: &[f32], at: usize) {
    let (amp, before) = sine_fit(l, at - 4000..at - 200);
    let (_, after) = sine_fit(l, at + 20_000..at + 40_000);
    assert!(
        before.abs() <= 0.25 && after.abs() <= 0.25,
        "lag {before:.2} frames before the join, {after:.2} after"
    );
    for w in (at - 480..at + 480).step_by(24) {
        let level = rms(&l[w..w + 48]) * std::f32::consts::SQRT_2;
        assert!(f64::from(level) >= amp * 0.5, "level {level} at {w}");
    }
}

#[test]
fn gapless_aac_boundary_has_no_gap() {
    // The cut in AAC by afconvert (delay 2112, padding 892 from iTunSMPB).
    let (l, at, info) = back_to_back("gapless-aac-1.m4a", "gapless-aac-2.m4a");
    assert_eq!((info.delay, info.padding), (2112, 892));
    assert_aac_join(&l, at);
}

#[test]
fn gapless_aac_edit_list_boundary_has_no_gap() {
    // The same cut by ffmpeg's AAC encoder, trimmed by its edit list.
    let (l, at, info) = back_to_back("gapless-aac-elst-1.m4a", "gapless-aac-elst-2.m4a");
    assert_eq!((info.delay, info.padding), (1024, 956));
    assert_aac_join(&l, at);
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
