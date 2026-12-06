//! Decoding: a file or stream into a [`DeckSource`], fed by its own thread.
//!
//! [`open_source`] probes the input with Symphonia (FLAC, MP3, AAC and ALAC
//! in MP4, Vorbis, WAV/PCM) plus the libopus adapter (Ogg Opus; libopus is
//! built statically), reads the gapless trim, and spawns a decode thread.
//! That thread is the source's feeder:
//!
//! 1. decode a packet and convert it to interleaved stereo `f32` (mono is
//!    doubled; of more channels the first two are kept);
//! 2. trim the encoder delay and padding;
//! 3. resample to the output rate when the source rate differs (see
//!    `resample`);
//! 4. write into the deck's ring through [`SourceFeeder`], waiting while the
//!    ring is full.
//!
//! At the end it flushes the resampler and writes the end mark. It stops when
//! the deck drops the source (replaced or stopped).
//!
//! # Seeks
//!
//! Before every write the thread asks [`SourceFeeder::poll_seek`] for a new
//! seek generation (see [`deck`](crate::deck)). On one it drops what it
//! holds, seeks Symphonia to the source frame (`frame · rate / out_rate`, in
//! the track's time base, plus any delay this module trims), resets the
//! decoder and the resampler, drops decoded frames before the target, and
//! writes on under the new generation. The feeder puts that generation's
//! mark before the samples, so the deck never plays a stale frame.
//!
//! # Gapless
//!
//! - MP3: Symphonia applies the LAME/Xing delay and padding.
//! - Ogg Opus: the adapter skips the pre-skip; the end granule trims the end.
//! - MP4 (AAC, ALAC): Symphonia applies neither edit lists nor `iTunSMPB`;
//!   this module trims what `iTunSMPB` says (see `gapless`). An AAC file
//!   with only an edit list (ffmpeg's) keeps its priming frames.
//!
//! Positions and `Seek { frame }` are frames at the output rate. When
//! resampling, a seek lands within one output frame of the exact spot.

use std::fmt;
use std::io::{Seek, SeekFrom};
use std::sync::OnceLock;
use std::thread;
use std::time::Duration;

use symphonia::core::codecs::audio::{AudioDecoder, AudioDecoderOptions};
use symphonia::core::codecs::registry::CodecRegistry;
use symphonia::core::errors::Error as SymError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, FormatReader, SeekMode, SeekTo, TrackType};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::packet::Packet;
use symphonia::core::units::{TimeBase, Timestamp};
use symphonia_adapter_libopus::OpusDecoder;

use crate::deck::{DeckSource, SourceFeeder};
use crate::gapless::{self, Trim};
use crate::resample::Resampler;

/// How long the thread sleeps when the ring is full or the stream is over.
const IDLE: Duration = Duration::from_millis(5);
/// Write once this many frames fit (or all that is left), not a trickle:
/// every write costs the deck a mark.
const MIN_WRITE: usize = 2048;

/// What the decoder found in the input.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceInfo {
    /// Symphonia's short codec name: `flac`, `mp3`, `aac`, `alac`, `opus`,
    /// `vorbis`, `pcm_s16le`, …
    pub codec: String,
    /// The source sample rate.
    pub rate: u32,
    /// The source channel count (the deck always gets stereo).
    pub channels: u16,
    /// The playable length in source frames (after the trim), when known.
    pub frames: Option<u64>,
    /// Encoder delay frames removed from the start, when known.
    pub delay: u32,
    /// Encoder padding frames removed from the end, when known.
    pub padding: u32,
}

impl SourceInfo {
    /// The playable length in frames at `out_rate`: what the decode thread
    /// writes (`round(frames · out_rate / rate)`), so a gapless handover
    /// can be stamped on the frame after it.
    pub fn output_frames(&self, out_rate: u32) -> Option<u64> {
        let (f, r, o) = (self.frames?, u64::from(self.rate), u64::from(out_rate));
        if r == 0 {
            return None;
        }
        Some((f * o + r / 2) / r)
    }
}

/// Why a source could not be opened.
#[derive(Debug)]
pub enum DecodeError {
    /// The container or codec is not supported, or the input is not audio.
    Unsupported(String),
    /// The input has no audio track.
    NoAudioTrack,
    /// Reading the input failed.
    Io(String),
    /// The resampler or the decode thread could not start.
    Setup(String),
}

impl fmt::Display for DecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DecodeError::Unsupported(e) => write!(f, "unsupported audio: {e}"),
            DecodeError::NoAudioTrack => write!(f, "no audio track"),
            DecodeError::Io(e) => write!(f, "could not read the audio: {e}"),
            DecodeError::Setup(e) => write!(f, "could not start decoding: {e}"),
        }
    }
}

impl std::error::Error for DecodeError {}

impl From<SymError> for DecodeError {
    fn from(e: SymError) -> Self {
        match e {
            SymError::IoError(e) => DecodeError::Io(e.to_string()),
            other => DecodeError::Unsupported(other.to_string()),
        }
    }
}

/// Codecs (and the containers that name them) this engine decodes.
const SUPPORTED: &[&str] = &[
    "flac", "mp3", "aac", "alac", "opus", "vorbis", "pcm", "wav", "wave", "m4a", "mp4", "ogg",
    "oga",
];

/// True when the engine decodes `codec_hint` (a codec or container name, any
/// case). The daemon asks the server for `format=opus` otherwise.
pub fn supported(codec_hint: &str) -> bool {
    let hint = codec_hint.trim().to_ascii_lowercase();
    SUPPORTED.contains(&hint.as_str()) || hint.starts_with("pcm_")
}

fn codecs() -> &'static CodecRegistry {
    static REGISTRY: OnceLock<CodecRegistry> = OnceLock::new();
    REGISTRY.get_or_init(|| {
        let mut registry = CodecRegistry::new();
        symphonia::default::register_enabled_codecs(&mut registry);
        registry.register_audio_decoder::<OpusDecoder>();
        registry
    })
}

/// Opens `reader` and starts its decode thread. `hint` is a file extension
/// or a MIME type; it helps the probe, the content decides. The source is
/// written at `out_rate`, with `read_ahead_s` seconds of ring (at least 0.5 s,
/// room for a stretch pre-roll).
///
/// Errors while decoding later end the stream early: the deck gets the end
/// mark and sends `Ended`.
pub fn open_source(
    reader: Box<dyn MediaSource>,
    hint: &str,
    out_rate: u32,
    read_ahead_s: f32,
) -> Result<(DeckSource, SourceInfo), DecodeError> {
    let (src, info, state) = prepare(reader, hint, out_rate, read_ahead_s)?;
    thread::Builder::new()
        .name("tagave-decode".into())
        .spawn(move || state.run())
        .map_err(|e| DecodeError::Setup(e.to_string()))?;
    Ok((src, info))
}

/// Probes the input and builds the decode thread's state.
fn prepare(
    reader: Box<dyn MediaSource>,
    hint: &str,
    out_rate: u32,
    read_ahead_s: f32,
) -> Result<(DeckSource, SourceInfo, Decoder), DecodeError> {
    if out_rate == 0 {
        return Err(DecodeError::Setup("no output rate".into()));
    }
    // An MP4 edit list, read before the probe (Symphonia ignores it): the
    // fallback when there is no iTunSMPB.
    let mut reader = reader;
    let edit_list = if reader.is_seekable() {
        let el = gapless::read_edit_list(&mut reader);
        reader
            .seek(SeekFrom::Start(0))
            .map_err(|e| DecodeError::Io(e.to_string()))?;
        el
    } else {
        None
    };
    let mss = MediaSourceStream::new(reader, Default::default());
    let mut probe_hint = Hint::new();
    let hint = hint.trim();
    if hint.contains('/') {
        probe_hint.mime_type(hint);
    } else if !hint.is_empty() {
        probe_hint.with_extension(&hint.to_ascii_lowercase());
    }
    let mut format = symphonia::default::get_probe().probe(
        &probe_hint,
        mss,
        FormatOptions::default(),
        MetadataOptions::default(),
    )?;

    let track = format
        .default_track(TrackType::Audio)
        .ok_or(DecodeError::NoAudioTrack)?
        .clone();
    let params = track
        .codec_params
        .as_ref()
        .and_then(|p| p.audio())
        .ok_or(DecodeError::NoAudioTrack)?
        .clone();
    let decoder = codecs().make_audio_decoder(&params, &AudioDecoderOptions::default())?;
    let rate = params
        .sample_rate
        .filter(|&r| r > 0)
        .ok_or_else(|| DecodeError::Unsupported("no sample rate".into()))?;
    let channels = params.channels.as_ref().map_or(2, |c| c.count()) as u16;

    // iTunSMPB, from the metadata the probe read.
    let manual = format
        .metadata()
        .skip_to_latest()
        .and_then(gapless::find_itunsmpb)
        .or_else(|| edit_list.map(|e| e.trim(rate)));
    let trim = manual.unwrap_or(Trim {
        delay: track.delay.unwrap_or(0),
        padding: track.padding.unwrap_or(0),
        frames: track.num_frames,
    });
    let info = SourceInfo {
        codec: decoder.codec_info().short_name.to_string(),
        rate,
        channels,
        frames: trim.frames,
        delay: trim.delay,
        padding: trim.padding,
    };

    let resampler = if rate == out_rate {
        None
    } else {
        Some(Resampler::new(rate, out_rate).map_err(DecodeError::Setup)?)
    };
    let time_base = track
        .time_base
        .or_else(|| TimeBase::try_from_recip(rate))
        .ok_or_else(|| DecodeError::Unsupported("no time base".into()))?;
    // At least half a second: a deck entering stretch mode takes a pre-roll
    // of up to 0.3 s (`Stretch::preroll_frames` at the top ratio) at once.
    let capacity = ((read_ahead_s.max(0.5) * out_rate as f32) as usize).max(4096);
    let (src, feeder) = DeckSource::new(capacity, None);
    let manual = manual.unwrap_or_default();
    // The libopus adapter drops the Ogg pre-skip from the first packet by
    // itself, so Opus timestamps run that far ahead of the trimmed frames.
    let skip_ts = if info.codec == "opus" {
        i64::from(track.delay.unwrap_or(0))
    } else {
        0
    };
    let state = Decoder {
        format: Some(format),
        hint: probe_hint,
        at_eof: false,
        retried: false,
        decoder,
        track_id: track.id,
        time_base,
        rate,
        out_rate,
        manual,
        skip_ts,
        resampler,
        feeder,
        index: -i64::from(manual.delay),
        resync: false,
        from: 0,
        held: Vec::new(),
        raw: Vec::new(),
        stereo: Vec::new(),
        resampled: Vec::new(),
        outq: Vec::new(),
        out_pos: 0,
        done: false,
    };
    Ok((src, info, state))
}

/// The decode thread's state.
struct Decoder {
    /// `None` only if reopening it failed (the stream then ends).
    format: Option<Box<dyn FormatReader>>,
    /// For reopening the reader (see `reopen`).
    hint: Hint,
    /// The reader returned its end (or an error).
    at_eof: bool,
    /// The current seek already reopened the reader once.
    retried: bool,
    decoder: Box<dyn AudioDecoder>,
    track_id: u32,
    time_base: TimeBase,
    rate: u32,
    out_rate: u32,
    /// The trim this module applies (iTunSMPB); zero when Symphonia trims.
    manual: Trim,
    /// Frames a decoder trims without the packet saying so (Opus pre-skip).
    skip_ts: i64,
    resampler: Option<Resampler>,
    feeder: SourceFeeder,
    /// The source frame (after the trim) of the next decoded frame.
    index: i64,
    /// Take `index` from the next packet's timestamp (after a seek).
    resync: bool,
    /// Drop decoded frames before this source frame (the seek target).
    from: u64,
    /// The last `manual.padding` frames, held back while the length is
    /// unknown (interleaved stereo).
    held: Vec<f32>,
    raw: Vec<f32>,
    stereo: Vec<f32>,
    resampled: Vec<f32>,
    /// Output-rate frames waiting for room in the ring.
    outq: Vec<f32>,
    out_pos: usize,
    /// The stream is over: everything left is in `outq`.
    done: bool,
}

impl Decoder {
    fn run(mut self) {
        loop {
            if self.feeder.is_abandoned() {
                return;
            }
            if let Some((_, frame)) = self.feeder.poll_seek() {
                self.seek(frame);
            }
            let left = (self.outq.len() - self.out_pos) / 2;
            if left > 0 {
                if self.feeder.free_frames() < left.min(MIN_WRITE) {
                    thread::sleep(IDLE);
                    continue;
                }
                let n = self.feeder.write(&self.outq[self.out_pos..]);
                self.out_pos += n * 2;
                if self.out_pos == self.outq.len() {
                    self.outq.clear();
                    self.out_pos = 0;
                }
                continue;
            }
            if self.done {
                if !self.feeder.is_finished() {
                    self.feeder.finish();
                }
                thread::sleep(IDLE);
                continue;
            }
            self.step();
        }
    }

    /// Decodes one packet into `outq`, or ends the stream.
    fn step(&mut self) {
        let Some(format) = self.format.as_mut() else {
            return self.end();
        };
        let packet = match format.next_packet() {
            Ok(Some(p)) => p,
            // The first read after a seek failed: Symphonia's MP4 reader
            // cannot read on after a seek once it has hit the end. Reopen
            // the reader and seek again, once.
            Err(_) if self.resync && !self.retried => {
                self.retried = true;
                if self.reopen() {
                    self.seek_reader(self.from);
                } else {
                    self.end();
                }
                return;
            }
            // The end, a broken stream, or a chained stream (not followed).
            Ok(None) | Err(_) => {
                self.at_eof = true;
                return self.end();
            }
        };
        if packet.track_id != self.track_id {
            return;
        }
        // The timestamp names the packet's first frame before Symphonia's
        // own trim (MP3 delay); the decoded buffer starts after it.
        let pts = first_kept(&packet);
        let decoded = match self.decoder.decode(&packet) {
            Ok(buf) => buf,
            // A damaged packet: skip it.
            Err(SymError::DecodeError(_)) | Err(SymError::IoError(_)) => return,
            Err(_) => return self.end(),
        };
        let channels = decoded.spec().channels().count();
        let frames = decoded.frames();
        if frames == 0 || channels == 0 {
            return;
        }
        decoded.copy_to_vec_interleaved(&mut self.raw);
        self.stereo.clear();
        to_stereo(&self.raw, channels, &mut self.stereo);

        if self.resync {
            self.resync = false;
            self.index = self.position_of(pts);
        }
        let first = self.index;
        self.index += frames as i64;

        // Keep source frames in [from, end).
        let end = self.manual.frames.map_or(i64::MAX, |f| f as i64);
        let lo = first.max(self.from as i64).max(0);
        let hi = self.index.min(end);
        if hi > lo {
            let (a, b) = ((lo - first) as usize * 2, (hi - first) as usize * 2);
            let keep = std::mem::take(&mut self.stereo);
            self.push(&keep[a..b]);
            self.stereo = keep;
        }
        if self.index >= end {
            self.end();
        }
    }

    /// Passes trimmed source frames on, holding back the padding while the
    /// length is unknown.
    fn push(&mut self, frames: &[f32]) {
        let hold = if self.manual.frames.is_none() {
            self.manual.padding as usize * 2
        } else {
            0
        };
        if hold == 0 {
            self.emit(frames);
            return;
        }
        self.held.extend_from_slice(frames);
        if self.held.len() > hold {
            let ready: Vec<f32> = self.held.drain(..self.held.len() - hold).collect();
            self.emit(&ready);
        }
    }

    fn emit(&mut self, frames: &[f32]) {
        let Some(r) = self.resampler.as_mut() else {
            self.outq.extend_from_slice(frames);
            return;
        };
        self.resampled.clear();
        if r.push(frames, &mut self.resampled).is_err() {
            self.done = true;
            return;
        }
        self.outq.extend_from_slice(&self.resampled);
    }

    /// The stream is over: drop the held padding, flush the resampler.
    fn end(&mut self) {
        if self.done {
            return;
        }
        self.held.clear();
        if let Some(r) = self.resampler.as_mut() {
            self.resampled.clear();
            // On error the stream simply ends where it got to.
            let _ = r.finish(&mut self.resampled);
            self.outq.extend_from_slice(&self.resampled);
        }
        self.done = true;
    }

    /// Moves to output frame `frame` for a new seek generation.
    fn seek(&mut self, frame: u64) {
        self.outq.clear();
        self.out_pos = 0;
        self.held.clear();
        self.done = false;
        if let Some(r) = self.resampler.as_mut() {
            r.reset();
        }
        let target = frame.saturating_mul(u64::from(self.rate)) / u64::from(self.out_rate);
        if self.manual.frames.is_some_and(|f| target >= f) {
            // Past the end: the new generation ends at once.
            self.done = true;
            return;
        }
        self.retried = false;
        // A reader that has hit its end may not read on after a seek
        // (Symphonia's MP4 reader): start it afresh.
        if self.at_eof && !self.reopen() {
            self.done = true;
            return;
        }
        self.seek_reader(target);
    }

    /// Seeks the reader to source frame `target` and resets the decoder.
    fn seek_reader(&mut self, target: u64) {
        let ts = target as i64 + i64::from(self.manual.delay) + self.skip_ts;
        let to = SeekTo::Timestamp {
            ts: Timestamp::new(self.frames_to_ts(ts)),
            track_id: self.track_id,
        };
        let Some(format) = self.format.as_mut() else {
            self.done = true;
            return;
        };
        match format.seek(SeekMode::Accurate, to) {
            Ok(_) => {
                self.decoder.reset();
                self.from = target;
                self.resync = true;
            }
            // Past the end, or the input cannot seek.
            Err(_) => self.done = true,
        }
    }

    /// Rewinds the input and probes it again. False if that failed (the
    /// input cannot seek, or it changed).
    fn reopen(&mut self) -> bool {
        self.at_eof = false;
        let Some(old) = self.format.take() else {
            return false;
        };
        let mut mss = old.into_inner();
        if mss.seek(SeekFrom::Start(0)).is_err() {
            return false;
        }
        match symphonia::default::get_probe().probe(
            &self.hint,
            mss,
            FormatOptions::default(),
            MetadataOptions::default(),
        ) {
            Ok(f) if f.tracks().iter().any(|t| t.id == self.track_id) => {
                self.format = Some(f);
                true
            }
            _ => false,
        }
    }

    /// The source frame (after every trim) a packet timestamp names.
    fn position_of(&self, ts: i64) -> i64 {
        self.ts_to_frames(ts) - i64::from(self.manual.delay) - self.skip_ts
    }

    fn ts_to_frames(&self, ts: i64) -> i64 {
        let tb = self.time_base;
        let n = i128::from(ts) * i128::from(tb.numer.get()) * i128::from(self.rate);
        (n / i128::from(tb.denom.get())) as i64
    }

    fn frames_to_ts(&self, frames: i64) -> i64 {
        let tb = self.time_base;
        let n = i128::from(frames) * i128::from(tb.denom.get());
        (n / (i128::from(tb.numer.get()) * i128::from(self.rate))) as i64
    }
}

/// The timestamp of a packet's first frame after Symphonia's trim.
fn first_kept(packet: &Packet) -> i64 {
    packet
        .pts
        .get()
        .saturating_add(i64::try_from(packet.trim_start.get()).unwrap_or(i64::MAX))
}

/// Interleaved `channels`-wide samples to interleaved stereo: mono is
/// doubled; of more channels the first two (front left, front right) are
/// kept.
fn to_stereo(raw: &[f32], channels: usize, out: &mut Vec<f32>) {
    out.reserve(raw.len() / channels * 2);
    for frame in raw.chunks_exact(channels) {
        let l = frame[0];
        let r = if channels > 1 { frame[1] } else { l };
        out.push(l);
        out.push(r);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mono_and_surround_become_stereo() {
        let mut out = Vec::new();
        to_stereo(&[0.1, 0.2], 1, &mut out);
        assert_eq!(out, [0.1, 0.1, 0.2, 0.2]);
        out.clear();
        to_stereo(&[1.0, 2.0, 3.0, 4.0, 5.0, 6.0], 3, &mut out);
        assert_eq!(out, [1.0, 2.0, 4.0, 5.0]);
    }

    /// Seeks take the position from the first packet's timestamp, so the
    /// timestamps must count trimmed frames the way sequential decoding does.
    #[test]
    fn packet_timestamps_match_the_trimmed_frame_count() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
        for name in [
            "sine.flac",
            "sine.wav",
            "sine.mp3",
            "sine-alac.m4a",
            "sine-aac.m4a",
            "sine.opus",
        ] {
            let file = std::fs::File::open(dir.join(name)).unwrap();
            let ext = name.rsplit('.').next().unwrap();
            let (_src, _info, mut d) = prepare(Box::new(file), ext, 48_000, 1.0).unwrap();
            let mut index = d.index;
            let mut packets = 0;
            let mut format = d.format.take().unwrap();
            while let Ok(Some(p)) = format.next_packet() {
                let at = d.position_of(first_kept(&p));
                let Ok(buf) = d.decoder.decode(&p) else {
                    continue;
                };
                // The first packet is special: Symphonia's trim can empty
                // it, and the Opus adapter drops the pre-skip from it only
                // on the first decode (never again after a seek).
                if packets > 0 && buf.frames() > 0 {
                    assert_eq!(at, index, "{name}: packet {packets}");
                }
                index += buf.frames() as i64;
                packets += 1;
            }
            assert!(packets > 10, "{name}");
        }
    }

    #[test]
    fn output_frames_rounds_like_the_resampler() {
        let info = SourceInfo {
            codec: "aac".into(),
            rate: 44_100,
            channels: 2,
            frames: Some(44_101),
            delay: 0,
            padding: 0,
        };
        assert_eq!(info.output_frames(48_000), Some(48_001));
        assert_eq!(info.output_frames(44_100), Some(44_101));
    }
}
