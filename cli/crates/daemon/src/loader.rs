//! Opens a track for a deck, on a thread of its own: the original file over
//! the network, or Opus from the cache when the engine cannot play the
//! original.

use std::path::PathBuf;
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::Duration;

use tagave_api::{ApiError, PlayerTrack};
use tagave_engine::{
    DeckSource, DecodeError, MediaSource, SeekControl, SourceInfo, open_source, supported,
};
use tokio::runtime::Handle;

use crate::cancel::{Cancel, CancelOnDrop};
use crate::errors::{Verdict, verdict};
use crate::fetch::{Failure, NetReader, NetState, Tuning};
use crate::loudness::LevelFor;
use crate::player::{Msg, PlayerTx};
use crate::session::Session;

/// Seconds of audio decoded ahead.
const READ_AHEAD_S: f32 = 10.0;
/// How much longer a start waits for a track's loudness.
const LEVEL_WAIT: Duration = Duration::from_secs(1);
/// HE-AAC that does not name itself opens as its AAC-LC core at half the rate,
/// without the upper band. Music in plain AAC at such a rate is rare, and
/// loses nothing as Opus.
const HE_AAC_CORE_RATE: u32 = 24_000;

/// Downloads of a transcode that breaks off or is too short.
const OPUS_TRIES: u32 = 5;

/// Audio of `has` ms is cut short for a track of `wanted` ms: more than 2 s
/// and more than 1% are missing. Rounding, encoder padding and the usual
/// estimates stay well inside that.
pub(crate) fn is_short(has: u64, wanted: u64) -> bool {
    has + (wanted / 100).max(2000) < wanted
}

/// A track ready for a deck.
pub(crate) struct Loaded {
    pub source: DeckSource,
    pub control: SeekControl,
    /// Its length in frames at the rate it was opened for.
    pub total: Option<u64>,
    pub level_db: f32,
    /// `None` when it plays from the cache.
    pub net: Option<Arc<NetState>>,
    /// The cache file it plays from.
    pub cached: Option<PathBuf>,
    /// MP3 and AAC without a length in the file get one from the bit rate.
    pub guessed: bool,
}

#[derive(Debug)]
pub(crate) enum LoadError {
    Cancelled,
    /// The file on the server was replaced meanwhile.
    Changed,
    /// The stream failed, for now or for good ([`verdict`] tells).
    Api(ApiError),
    /// The audio cannot be decoded.
    Audio(String),
}

impl LoadError {
    /// Another track may still play.
    pub fn is_the_track(&self) -> bool {
        match self {
            Self::Cancelled | Self::Changed => false,
            Self::Api(err) => verdict(err) == Verdict::Track,
            Self::Audio(_) => true,
        }
    }
}

pub(crate) struct Job {
    /// Comes back with the result.
    pub id: u64,
    pub session: Arc<Session>,
    pub track: PlayerTrack,
    /// The output's rate.
    pub rate: u32,
    pub level: LevelFor,
    pub cache_max: u64,
    pub tuning: Tuning,
}

impl Job {
    /// The player gets `Msg::Loaded`. Dropping the handle stops the load, and
    /// later the track's download.
    pub fn start(self, rt: &Handle, player: PlayerTx) -> CancelOnDrop {
        let cancel = Cancel::default();
        let handle = CancelOnDrop(cancel.clone());
        let (rt, id, to) = (rt.clone(), self.id, player.clone());
        let thread = thread::Builder::new().name("tagave-load".into());
        let started = thread.spawn(move || {
            let result = self.load(&rt, &cancel).map(Box::new);
            player.send(Msg::Loaded(id, result));
        });
        if let Err(err) = started {
            to.send(Msg::Loaded(id, Err(LoadError::Audio(err.to_string()))));
        }
        handle
    }

    fn load(&self, rt: &Handle, cancel: &Cancel) -> Result<Loaded, LoadError> {
        let (tx, level) = mpsc::channel();
        let (session, wanted) = (self.session.clone(), self.level.clone());
        rt.spawn(async move {
            let _ = tx.send(session.levels.db(&session.api, &wanted).await);
        });
        let original = if needs_opus(&self.track) {
            None
        } else {
            match self.original(rt, cancel) {
                // replaced while it was opened
                Err(LoadError::Changed) => self.original(rt, cancel)?,
                first => first?,
            }
        };
        let ((source, info), net, cached) = match original {
            Some((opened, net)) => (opened, Some(net), None),
            None => {
                let (opened, path) = self.opus(rt, cancel)?;
                (opened, None, path)
            }
        };
        Ok(Loaded {
            control: source.control(),
            total: info.output_frames(self.rate),
            level_db: level.recv_timeout(LEVEL_WAIT).unwrap_or(0.0),
            source,
            net,
            cached,
            guessed: matches!(info.codec.as_str(), "mp3" | "aac"),
        })
    }

    /// `None` when only a transcode will do.
    fn original(&self, rt: &Handle, cancel: &Cancel) -> Result<Option<Original>, LoadError> {
        let track = &self.track;
        let client = &self.session.audio;
        let from = (client, &self.session.streams);
        let reader = NetReader::open(rt, from, &track.local_track_id, self.tuning, cancel);
        let reader = match reader.ok_or(LoadError::Cancelled)? {
            Ok(reader) => reader,
            Err(Failure::Api(err)) => return Err(LoadError::Api(err)),
            Err(Failure::NoLength | Failure::Changed) => return Ok(None),
        };
        let net = reader.state();
        let hint = track.mime.as_deref().or(track.container.as_deref());
        match self.decode(Box::new(reader), hint.unwrap_or_default()) {
            Ok((_, info)) if info.codec == "aac" && info.rate <= HE_AAC_CORE_RATE => {
                // its stream makes room for the transcode
                net.close();
                cancel.stop();
                Ok(None)
            }
            Ok(opened) => Ok(Some((opened, net))),
            Err(_) if cancel.is_cancelled() => Err(LoadError::Cancelled),
            Err(DecodeError::Setup(err)) => Err(LoadError::Audio(err)),
            Err(_) => match net.failure() {
                // the network's fault, not the file's
                Some(Failure::Api(err)) => Err(LoadError::Api(err)),
                Some(Failure::Changed) => Err(LoadError::Changed),
                _ => Ok(None),
            },
        }
    }

    /// The transcode, from the cache or the server, and its cache file.
    ///
    /// A new one is kept only when it is as long as the library says. The
    /// library can be wrong, so a short one also counts as whole when two
    /// downloads are equally long.
    /// `None` for the file when the transcode is not kept (`Cache::path`).
    fn opus(&self, rt: &Handle, cancel: &Cancel) -> Result<(Opened, Option<PathBuf>), LoadError> {
        let (session, id) = (&self.session, &self.track.local_track_id);
        let (cache, tuning) = (&session.cache, self.tuning);
        let (with, track) = (session.clone(), id.clone());
        let path = cancel.wait(rt, async move {
            let Session { audio, streams, .. } = &*with;
            with.cache.path(audio, streams, &track, tuning).await
        });
        let path = path.ok_or(LoadError::Cancelled)?.map_err(LoadError::Api)?;
        if let Some(file) = path.as_ref().and_then(|path| cache.get(path))
            && let Ok(opened) = self.decode(Box::new(file), "opus")
        {
            return Ok((opened, path));
        }
        let mut lengths: Vec<u64> = Vec::new();
        let mut tries = 0;
        while tries < OPUS_TRIES {
            let (with, track) = (session.clone(), id.clone());
            let part = cancel.wait(rt, async move {
                if tries > 0 {
                    tuning.pause(&mut { tries }).await;
                }
                let Session { audio, streams, .. } = &*with;
                with.cache.download(audio, streams, &track, tuning).await
            });
            tries += 1;
            let part = part.ok_or(LoadError::Cancelled)?.map_err(LoadError::Api)?;
            let Some(part) = part else { continue };
            let file = part.open().map_err(LoadError::Api)?;
            let opened = self.decode(Box::new(file), "opus");
            let opened = opened.map_err(|err| LoadError::Audio(err.to_string()))?;
            if let (Some(has), Some(wanted)) = (part.length_ms(), self.track.duration_ms)
                && is_short(has, wanted)
                && !lengths.iter().any(|other| other.abs_diff(has) <= 1000)
            {
                lengths.push(has);
                continue;
            }
            if let Some(path) = &path {
                cache
                    .keep(&part, path, self.cache_max)
                    .map_err(LoadError::Api)?;
            }
            // not kept: the open file plays on after the part is removed
            return Ok((opened, path));
        }
        Err(LoadError::Audio("The transcode breaks off".into()))
    }

    fn decode(&self, reader: Box<dyn MediaSource>, hint: &str) -> Result<Opened, DecodeError> {
        open_source(reader, hint, self.rate, READ_AHEAD_S)
    }
}

type Opened = (DeckSource, SourceInfo);
type Original = (Opened, Arc<NetState>);

/// The engine has no decoder for this codec. The server names codecs as
/// music-metadata does: `MPEG 1 Layer 3`, `MPEG-4/AAC`, `Vorbis I`.
pub(crate) fn needs_opus(track: &PlayerTrack) -> bool {
    let Some(codec) = &track.codec else {
        return false;
    };
    let codec = codec.trim_matches(['\0', ' ']).to_ascii_lowercase();
    let name = if codec.contains("layer 3") || codec.contains("layer iii") {
        "mp3"
    } else if codec.contains("aac") {
        "aac"
    } else {
        codec.split([' ', '/']).next().unwrap_or_default()
    };
    !name.is_empty() && !supported(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_server_s_codec_names() {
        let track = |codec: &str| {
            let track = serde_json::json!({ "localTrackId": "t", "discNo": 1, "trackNo": 1, "title": "",
                "artist": "", "album": "", "albumArtist": "", "durationMs": null, "container": null,
                "codec": codec, "lossless": null, "mime": null, "available": true, "reason": null });
            serde_json::from_value::<PlayerTrack>(track).unwrap()
        };
        for codec in [
            "FLAC",
            "flac\0\0",
            "MPEG 1 Layer 3",
            "MPEG 2 Layer 3",
            "MP3",
            "MPEG-4/AAC",
            "ALAC",
            "Vorbis I",
            "Opus",
            "PCM",
            "pcm_s16le",
            "",
        ] {
            assert!(!needs_opus(&track(codec)), "{codec}");
        }
        for codec in [
            "DSD",
            "dsd_lsbf",
            "WavPack",
            "Monkey's Audio",
            "MPEG 1 Layer 2",
            "AC-3",
        ] {
            assert!(needs_opus(&track(codec)), "{codec}");
        }
    }
}
