//! Decoding: a file or stream into a [`DeckSource`], fed by its own thread.
//!
//! [`open_source`] probes the input with Symphonia (FLAC, MP3, AAC and ALAC
//! in MP4, Vorbis, WAV/PCM) plus the libopus adapter (Ogg Opus; libopus is
//! built statically), reads the gapless trim, and spawns a decode thread.
//! That thread is the source's feeder:
//!
//! 1. decode a packet and convert it to interleaved stereo `f32` (mono is
//!    doubled; more channels fold down with ITU-R BS.775 gains, see
//!    `downmix`);
//! 2. trim the encoder delay and padding;
//! 3. resample to the output rate when the source rate differs (see
//!    `resample`);
//! 4. write into the deck's ring through [`SourceFeeder`], waiting while the
//!    ring is full.
//!
//! At the end it flushes the resampler, writes the end mark and parks until
//! a seek. It stops when the deck drops the source (replaced or stopped).
//!
//! # Seeks
//!
//! Before every write the thread asks [`SourceFeeder::poll_seek`] for a new
//! seek generation (see [`deck`](crate::deck)). On one it drops what it
//! holds, seeks Symphonia to the source frame (`frame · rate / out_rate`, in
//! the track's time base, plus any delay this module trims), resets the
//! decoder and the resampler, drops decoded frames before the target, and
//! writes on under the new generation. AAC and Opus seek a little early
//! and drop the extra frames too (a packet for AAC's overlap, 80 ms for
//! Opus per RFC 7845), so the decoder is settled at the target. The feeder puts that generation's
//! mark before the samples, so the deck never plays a stale frame.
//!
//! # Gapless
//!
//! - MP3: Symphonia applies the LAME/Xing delay and padding.
//! - Ogg Opus: the adapter skips the pre-skip; the end granule trims the end.
//! - MP4 (AAC, ALAC): Symphonia applies neither edit lists nor `iTunSMPB`;
//!   this module trims what `iTunSMPB` says, or else what the audio track's
//!   edit list says (ffmpeg writes no `iTunSMPB`; see `gapless`).
//!
//! Positions and `Seek { frame }` are frames at the output rate. When
//! resampling, a seek lands within one output frame of the exact spot.

use std::fmt;
use std::io::{Seek, SeekFrom};
use std::ops::RangeInclusive;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::OnceLock;
use std::thread;
use std::time::Duration;

use symphonia::core::audio::{Channels, Position};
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

/// How long the thread sleeps when the ring is full.
const IDLE: Duration = Duration::from_millis(5);
/// The longest the thread stays parked after the end of the stream (a
/// seek or the deck dropping the source wake it at once).
const PARKED: Duration = Duration::from_secs(1);
/// Write once this many frames fit (or all that is left), not a trickle:
/// every write costs the deck a mark.
const MIN_WRITE: usize = 2048;
/// The sample rates played. Speech goes down to 7350 Hz, PCM up to 768 kHz.
const RATES: RangeInclusive<u32> = 4_000..=768_000;
/// As many as a WAV file can name a place for.
const MAX_CHANNELS: usize = 32;
/// The longest packet, in frames: FLAC and ALAC have the largest.
const MAX_PACKET: u128 = 65_536;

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
    /// The reader can seek (`MediaSource::is_seekable`). Seeks on a source
    /// that cannot fail: the deck sends `SeekFailed`, then `Ended`.
    pub seekable: bool,
}

impl SourceInfo {
    /// The playable length in frames at `out_rate`: what the decode thread
    /// writes (`round(frames · out_rate / rate)`), so a gapless handover
    /// can be stamped on the frame after it. `None` when the length (from
    /// file metadata, so possibly corrupt) does not fit in a `u64` after
    /// the conversion.
    pub fn output_frames(&self, out_rate: u32) -> Option<u64> {
        let (f, r, o) = (
            u128::from(self.frames?),
            u128::from(self.rate),
            u128::from(out_rate),
        );
        if r == 0 {
            return None;
        }
        u64::try_from((f * o + r / 2) / r).ok()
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
const SUPPORTED: &[&str] = &["flac", "mp3", "aac", "alac", "opus", "vorbis", "pcm"];

/// True when the engine has a decoder for `codec` (a codec name such as the
/// server's `codec` field: `flac`, `mp3`, `aac`, `alac`, `opus`, `vorbis`,
/// `pcm` or `pcm_*`; any case). Container names (`wav`, `m4a`, `ogg`) say
/// nothing about the codec inside and are not matched.
///
/// A supported name is not a promise: Symphonia's AAC decoder takes AAC-LC
/// only, at most two channels, and has no SBR. HE-AAC signalled
/// hierarchically (object type 5), or a 5.1 AAC file, reports `aac` but
/// fails to open with [`DecodeError::Unsupported`]. HE-AAC signalled
/// backward-compatibly or implicitly (what afconvert writes) opens as its
/// AAC-LC core: half the sample rate, no upper band (an afconvert HE-AAC
/// file at 44.1 kHz opens as 22 050 Hz AAC). The daemon (C6) asks the
/// server for `format=opus` when this returns false and when `open_source`
/// fails with `DecodeError::Unsupported`.
pub fn supported(codec: &str) -> bool {
    let codec = codec.trim().to_ascii_lowercase();
    SUPPORTED.contains(&codec.as_str()) || codec.starts_with("pcm_")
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
/// Errors while decoding later, a decoder's panic among them, end the stream
/// early: the deck gets the end mark and sends `Ended`.
///
/// Seeking needs a seekable reader (a file, or an HTTP reader that serves
/// ranges): check [`SourceInfo::seekable`]. A seek the reader cannot do
/// ends the stream with `EngineEvent::SeekFailed` for that generation,
/// then `Ended`, so it is not mistaken for the end of the track.
pub fn open_source(
    reader: Box<dyn MediaSource>,
    hint: &str,
    out_rate: u32,
    read_ahead_s: f32,
) -> Result<(DeckSource, SourceInfo), DecodeError> {
    let opening = AssertUnwindSafe(|| prepare(reader, hint, out_rate, read_ahead_s));
    let (src, info, mut state) = catch_unwind(opening)
        .unwrap_or_else(|_| Err(DecodeError::Unsupported("the decoder panicked".into())))?;
    thread::Builder::new()
        .name("tagave-decode".into())
        .spawn(move || {
            while catch_unwind(AssertUnwindSafe(|| state.run())).is_err() {
                state.give_up();
            }
        })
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
    let seekable = reader.is_seekable();
    let edit_list = if seekable {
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
    let rate = params
        .sample_rate
        .ok_or_else(|| DecodeError::Unsupported("no sample rate".into()))?;
    let channels = params.channels.as_ref().map_or(2, |c| c.count());
    plausible(rate, channels)?;
    let channels = channels as u16;
    let decoder = codecs().make_audio_decoder(&params, &AudioDecoderOptions::default())?;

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
        seekable,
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
    let capacity = ((read_ahead_s.max(0.5) * out_rate as f32) as usize).max(8192);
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
        seek_failed: false,
        mix: Vec::new(),
        mix_for: None,
        preroll: match info.codec.as_str() {
            "aac" => 1024,
            "opus" => u64::from(rate) * 80 / 1000,
            _ => 0,
        },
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
    /// It is over because the last seek failed.
    seek_failed: bool,
    /// Frames decoded and dropped before a seek target: an AAC packet (its
    /// MDCT overlaps the one before), 80 ms for Opus (RFC 7845), else 0.
    preroll: u64,
    /// The fold-down to stereo, and the layout it was made for.
    mix: Mix,
    mix_for: Option<Channels>,
}

impl Decoder {
    /// After a panic: what is decoded still plays, then the stream ends.
    /// Later seeks fail.
    fn give_up(&mut self) {
        self.format = None;
        self.resampler = None;
        self.at_eof = true;
        self.held.clear();
        self.done = true;
    }

    fn run(&mut self) {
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
                    if self.seek_failed {
                        self.feeder.fail_seek();
                    } else {
                        self.feeder.finish();
                    }
                }
                if self.feeder.is_finished() {
                    // Nothing to do until a seek or the deck drops the
                    // source; both wake the thread.
                    self.feeder.wait_for_seek(PARKED);
                } else {
                    thread::sleep(IDLE);
                }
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
        let frames = match self.decoder.decode(&packet) {
            Ok(decoded) => {
                let channels = decoded.spec().channels();
                let frames = decoded.frames();
                if frames == 0 || channels.count() == 0 {
                    return;
                }
                if self.mix_for.as_ref() != Some(channels) {
                    self.mix = downmix(channels);
                    self.mix_for = Some(channels.clone());
                }
                decoded.copy_to_vec_interleaved(&mut self.raw);
                self.stereo.clear();
                to_stereo(&self.raw, &self.mix, &mut self.stereo);
                frames
            }
            // A damaged packet: its frames play as silence, so the frames
            // after it keep their place.
            Err(SymError::DecodeError(_)) | Err(SymError::IoError(_)) => {
                let frames = packet_frames(&packet, self.time_base, self.rate);
                if frames == 0 {
                    return;
                }
                self.stereo.clear();
                self.stereo.resize(frames * 2, 0.0);
                frames
            }
            Err(_) => return self.end(),
        };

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
        self.seek_failed = false;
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
            self.seek_failed = true;
            return;
        }
        self.seek_reader(target);
    }

    /// Seeks the reader to source frame `target` and resets the decoder.
    /// The reader lands `preroll` frames early; those frames are decoded
    /// and dropped, so the decoder state is settled at the target.
    fn seek_reader(&mut self, target: u64) {
        let start = target.saturating_sub(self.preroll);
        let ts = start as i64 + i64::from(self.manual.delay) + self.skip_ts;
        let to = SeekTo::Timestamp {
            ts: Timestamp::new(self.frames_to_ts(ts)),
            track_id: self.track_id,
        };
        let Some(format) = self.format.as_mut() else {
            self.done = true;
            self.seek_failed = true;
            return;
        };
        match format.seek(SeekMode::Accurate, to) {
            Ok(_) => {
                self.decoder.reset();
                self.from = target;
                self.resync = true;
            }
            // The input cannot seek (seeks past the end stop earlier, at
            // the known length, or land on the last packet).
            Err(_) => {
                self.done = true;
                self.seek_failed = true;
            }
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

/// Refuses headers that would make buffers grow without end: a decoder's with
/// the channels, the resampler's with the output rate over `rate`.
fn plausible(rate: u32, channels: usize) -> Result<(), DecodeError> {
    let refused = if !RATES.contains(&rate) {
        format!("{rate} Hz")
    } else if channels > MAX_CHANNELS {
        format!("{channels} channels")
    } else {
        return Ok(());
    };
    Err(DecodeError::Unsupported(refused))
}

/// The frames a packet decodes to: its duration less its trims. At most
/// [`MAX_PACKET`], whatever the file says.
fn packet_frames(packet: &Packet, tb: TimeBase, rate: u32) -> usize {
    let to_frames = |ts: u64| {
        u128::from(ts) * u128::from(tb.numer.get()) * u128::from(rate) / u128::from(tb.denom.get())
    };
    let trims = to_frames(packet.trim_start.get()) + to_frames(packet.trim_end.get());
    let frames = to_frames(packet.dur.get()).saturating_sub(trims);
    frames.min(MAX_PACKET) as usize
}

/// A stereo fold-down: the (left, right) gain of each input channel, in
/// the decoder's channel order.
type Mix = Vec<[f32; 2]>;

/// The fold-down for `channels`. Mono is doubled and stereo passes through.
/// More channels mix by ITU-R BS.775: centre and surrounds at -3 dB
/// (0.7071) into their side, LFE dropped; the result is scaled so that
/// full scale on every channel stays at full scale (the largest gain sum
/// becomes 1). Discrete channels take the WAV layout for their count;
/// channels without a known position go to both sides at half gain.
fn downmix(channels: &Channels) -> Mix {
    const K: f32 = std::f32::consts::FRAC_1_SQRT_2;
    let n = channels.count();
    let positions = match channels {
        Channels::Positioned(p) => Some(*p),
        Channels::Discrete(c) if *c > 2 => Position::from_wave_channel_count(u32::from(*c)),
        _ => None,
    };
    let Some(positions) = positions.filter(|_| n > 2) else {
        return match n {
            0 => Vec::new(),
            1 => vec![[1.0, 1.0]],
            2 => vec![[1.0, 0.0], [0.0, 1.0]],
            _ => vec![[0.5, 0.5]; n],
        };
    };
    let left = Position::FRONT_LEFT
        | Position::REAR_LEFT
        | Position::FRONT_LEFT_CENTER
        | Position::SIDE_LEFT;
    let right = Position::FRONT_RIGHT
        | Position::REAR_RIGHT
        | Position::FRONT_RIGHT_CENTER
        | Position::SIDE_RIGHT;
    let mut mix: Mix = positions
        .iter()
        .map(|p| {
            if p == Position::FRONT_LEFT {
                [1.0, 0.0]
            } else if p == Position::FRONT_RIGHT {
                [0.0, 1.0]
            } else if p == Position::FRONT_CENTER || p == Position::REAR_CENTER {
                [K, K]
            } else if p == Position::LFE1 || p == Position::LFE2 {
                [0.0, 0.0]
            } else if left.contains(p) {
                [K, 0.0]
            } else if right.contains(p) {
                [0.0, K]
            } else {
                [0.5, 0.5]
            }
        })
        .collect();
    mix.resize(n, [0.5, 0.5]);
    let sum = |i: usize| mix.iter().map(|g| g[i]).sum::<f32>();
    let norm = sum(0).max(sum(1));
    if norm > 1.0 {
        for g in &mut mix {
            g[0] /= norm;
            g[1] /= norm;
        }
    }
    mix
}

/// Interleaved samples (one per `mix` entry per frame) to interleaved
/// stereo.
fn to_stereo(raw: &[f32], mix: &Mix, out: &mut Vec<f32>) {
    let channels = mix.len();
    if channels == 0 {
        return;
    }
    out.reserve(raw.len() / channels * 2);
    for frame in raw.chunks_exact(channels) {
        let (mut l, mut r) = (0.0, 0.0);
        for (v, g) in frame.iter().zip(mix) {
            l += v * g[0];
            r += v * g[1];
        }
        out.push(l);
        out.push(r);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mono_and_stereo_pass_through() {
        let mut out = Vec::new();
        to_stereo(&[0.1, 0.2], &downmix(&Channels::Discrete(1)), &mut out);
        assert_eq!(out, [0.1, 0.1, 0.2, 0.2]);
        out.clear();
        let stereo = Channels::Positioned(Position::FRONT_LEFT | Position::FRONT_RIGHT);
        to_stereo(&[0.1, 0.2], &downmix(&stereo), &mut out);
        assert_eq!(out, [0.1, 0.2]);
    }

    #[test]
    fn surround_folds_down_with_itu_gains() {
        // 5.1 (FL FR FC LFE SL SR): L = FL + 0.7071·FC + 0.7071·SL, R the
        // mirror, LFE dropped, scaled by 1 / (1 + 2 · 0.7071) so nothing
        // clips.
        let five_one = Channels::Positioned(Position::from_wave_channel_count(6).unwrap());
        let m = downmix(&five_one);
        let n = 1.0 / (1.0 + 2.0 * std::f32::consts::FRAC_1_SQRT_2);
        let k = std::f32::consts::FRAC_1_SQRT_2 * n;
        let mut out = Vec::new();
        for (frame, want) in [
            ([1.0, 0.0, 0.0, 0.0, 0.0, 0.0], [n, 0.0]),
            ([0.0, 1.0, 0.0, 0.0, 0.0, 0.0], [0.0, n]),
            ([0.0, 0.0, 1.0, 0.0, 0.0, 0.0], [k, k]),
            ([0.0, 0.0, 0.0, 1.0, 0.0, 0.0], [0.0, 0.0]),
            ([0.0, 0.0, 0.0, 0.0, 1.0, 0.0], [k, 0.0]),
            ([0.0, 0.0, 0.0, 0.0, 0.0, 1.0], [0.0, k]),
            ([1.0; 6], [1.0, 1.0]),
        ] {
            out.clear();
            to_stereo(&frame, &m, &mut out);
            assert!(
                (out[0] - want[0]).abs() < 1e-6 && (out[1] - want[1]).abs() < 1e-6,
                "{frame:?} -> {out:?}, want {want:?}"
            );
        }
        // Discrete channels with a WAV count are taken as its layout.
        assert_eq!(downmix(&Channels::Discrete(6)), m);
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
                    // A damaged packet is replaced by this much silence.
                    // (Not checked on an end-trimmed last packet: the Opus
                    // adapter leaves the end trim to the stream's length.)
                    assert!(
                        p.trim_end.get() > 0
                            || packet_frames(&p, d.time_base, d.rate) == buf.frames(),
                        "{name}: packet {packets} length"
                    );
                }
                index += buf.frames() as i64;
                packets += 1;
            }
            assert!(packets > 10, "{name}");
        }
    }

    #[test]
    fn the_silence_for_a_damaged_packet_has_a_limit() {
        use symphonia::core::units::Duration;
        let tb = TimeBase::try_from_recip(1).unwrap();
        for (seconds, rate, frames) in [
            (1, 44_100, 44_100),
            (1 << 20, 44_100, 65_536),
            (1, u32::MAX, 65_536),
            (u64::MAX, u32::MAX, 65_536),
        ] {
            let dur = Duration::new(seconds);
            let packet = Packet::new(0, Timestamp::new(0), dur, Vec::new());
            let got = packet_frames(&packet, tb, rate);
            assert_eq!(got, frames, "{seconds} s at {rate}");
        }
    }

    #[test]
    fn only_so_many_channels() {
        assert!(plausible(44_100, 32).is_ok());
        assert!(plausible(44_100, 33).is_err());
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
            seekable: true,
        };
        assert_eq!(info.output_frames(48_000), Some(48_001));
        assert_eq!(info.output_frames(44_100), Some(44_101));
    }

    #[test]
    fn output_frames_survives_a_huge_length() {
        let info = SourceInfo {
            codec: "aac".into(),
            rate: 44_100,
            channels: 2,
            frames: Some(u64::MAX / 2),
            delay: 0,
            padding: 0,
            seekable: true,
        };
        // Fits after the division at a lower output rate.
        assert_eq!(info.output_frames(22_050), Some(1 << 62));
        // Does not fit at a higher one.
        assert_eq!(info.output_frames(96_000), None);
    }
}
