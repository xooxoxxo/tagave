//! Opens a track for a deck, on a thread of its own: the original file over
//! the network, or Opus from the cache when the engine cannot play the
//! original.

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

/// A track ready for a deck.
pub(crate) struct Loaded {
    pub source: DeckSource,
    pub control: SeekControl,
    /// Its length in frames at the rate it was opened for.
    pub total: Option<u64>,
    pub level_db: f32,
    /// `None` when it plays from the cache.
    pub net: Option<Arc<NetState>>,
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
        let ((source, info), net) = match original {
            Some((opened, net)) => (opened, Some(net)),
            None => (self.opus(rt, cancel)?, None),
        };
        Ok(Loaded {
            control: source.control(),
            total: info.output_frames(self.rate),
            level_db: level.recv_timeout(LEVEL_WAIT).unwrap_or(0.0),
            source,
            net,
        })
    }

    /// `None` when only a transcode will do.
    fn original(&self, rt: &Handle, cancel: &Cancel) -> Result<Option<Original>, LoadError> {
        let track = &self.track;
        let client = &self.session.audio;
        let reader = NetReader::open(rt, client, &track.local_track_id, self.tuning, cancel);
        let reader = match reader.ok_or(LoadError::Cancelled)? {
            Ok(reader) => reader,
            Err(Failure::Api(err)) => return Err(LoadError::Api(err)),
            Err(Failure::NoLength | Failure::Changed) => return Ok(None),
        };
        let net = reader.state();
        let hint = track.mime.as_deref().or(track.container.as_deref());
        match self.decode(Box::new(reader), hint.unwrap_or_default()) {
            Ok((_, info)) if info.codec == "aac" && info.rate <= HE_AAC_CORE_RATE => Ok(None),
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

    fn opus(&self, rt: &Handle, cancel: &Cancel) -> Result<Opened, LoadError> {
        let (session, track) = (self.session.clone(), self.track.clone());
        let (max, tuning) = (self.cache_max, self.tuning);
        let download = async move {
            let Session { cache, audio, .. } = &*session;
            cache.opus(audio, &track, max, tuning).await
        };
        let file = cancel.wait(rt, download).ok_or(LoadError::Cancelled)?;
        self.decode(Box::new(file.map_err(LoadError::Api)?), "opus")
            .map_err(|err| LoadError::Audio(err.to_string()))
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
