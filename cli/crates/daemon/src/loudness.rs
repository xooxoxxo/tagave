//! Loudness matching, by the web player's rule (`loudness.ts`).

use std::collections::HashMap;
use std::sync::Mutex;

use tagave_api::{Client, DjTrack};

use crate::config::Normalize;

const TARGET_LUFS: f64 = -14.0;
const MAX_BOOST_DB: f64 = 6.0;
const MAX_CUT_DB: f64 = -12.0;
/// The true peak a level may reach.
const CEILING_DBTP: f64 = -1.0;

#[derive(Clone, Copy, Debug, PartialEq)]
struct Measured {
    lufs: f64,
    peak: Option<f64>,
}

impl Measured {
    fn of(track: &DjTrack) -> Option<Self> {
        let known = |value: Option<f64>| value.filter(|value| value.is_finite());
        Some(Self {
            lufs: known(track.lufs_integrated)?,
            peak: known(track.true_peak_dbtp),
        })
    }

    /// −14 − LUFS within −12 … +6 dB, with the peak at or below −1 dBTP.
    fn gain_db(self) -> f64 {
        let db = (TARGET_LUFS - self.lufs).clamp(MAX_CUT_DB, MAX_BOOST_DB);
        self.peak.map_or(db, |peak| db.min(CEILING_DBTP - peak))
    }
}

/// What a level is asked for.
#[derive(Clone, Debug)]
pub(crate) struct LevelFor {
    pub mode: Normalize,
    pub track_id: String,
    pub album_id: String,
    /// The queue's tracks of that album, `track_id` included.
    pub album: Vec<String>,
    /// The tracks that play after it.
    pub coming: Vec<String>,
}

#[derive(Default)]
struct Known {
    tracks: HashMap<String, Measured>,
    /// An album keeps its first level, so it does not change between tracks.
    albums: HashMap<String, f64>,
}

/// Measurements seen so far.
#[derive(Default)]
pub(crate) struct Levels(Mutex<Known>);

impl Levels {
    /// The level in dB; 0 without a measurement or the DJ module.
    pub async fn db(&self, client: &Client, wanted: &LevelFor) -> f32 {
        let ids = match wanted.mode {
            Normalize::Off => return 0.0,
            Normalize::Track => std::slice::from_ref(&wanted.track_id),
            Normalize::Album => &wanted.album,
        };
        let missing = |id: &&String| !self.known().tracks.contains_key(*id);
        if ids.iter().any(|id| missing(&id)) {
            // the coming tracks too: asking has the server measure them
            let ask = ids.iter().chain(&wanted.coming).filter(missing);
            let ask: Vec<String> = ask.cloned().collect();
            let found = client.dj_tracks(&ask).await.unwrap_or_default();
            let mut known = self.known();
            for track in found {
                if let Some(measured) = Measured::of(&track) {
                    known.tracks.insert(track.local_track_id, measured);
                }
            }
        }
        let mut known = self.known();
        let db = if wanted.mode == Normalize::Track {
            known.tracks.get(&wanted.track_id).map(|m| m.gain_db())
        } else if let Some(db) = known.albums.get(&wanted.album_id) {
            Some(*db)
        } else {
            let found = ids.iter().filter_map(|id| known.tracks.get(id).copied());
            let db = together(&found.collect::<Vec<_>>()).map(Measured::gain_db);
            if let Some(db) = db {
                known.albums.insert(wanted.album_id.clone(), db);
            }
            db
        };
        db.unwrap_or(0.0) as f32
    }

    fn known(&self) -> std::sync::MutexGuard<'_, Known> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }
}

/// Several tracks as one: the mean of their energy, and the highest peak.
fn together(tracks: &[Measured]) -> Option<Measured> {
    if tracks.is_empty() {
        return None;
    }
    let energy: f64 = tracks.iter().map(|t| 10f64.powf(t.lufs / 10.0)).sum();
    Some(Measured {
        lufs: 10.0 * (energy / tracks.len() as f64).log10(),
        peak: tracks.iter().filter_map(|t| t.peak).reduce(f64::max),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn measured(lufs: f64, peak: impl Into<Option<f64>>) -> Measured {
        Measured {
            lufs,
            peak: peak.into(),
        }
    }

    #[test]
    fn the_web_rule() {
        for (lufs, peak, db) in [
            (-8.0, None, -6.0),
            (-20.0, Some(-0.5), -0.5),
            (-20.0, Some(-12.0), 6.0),
            (-40.0, None, 6.0),
            (0.0, None, -12.0),
            (-14.0, Some(0.5), -1.5),
        ] {
            assert_eq!(measured(lufs, peak).gain_db(), db, "{lufs} {peak:?}");
        }
    }

    #[test]
    fn an_album_is_one_piece() {
        let one = together(&[measured(-10.0, -3.0), measured(-10.0, -0.2)]).unwrap();
        assert!((one.lufs + 10.0).abs() < 1e-9);
        assert_eq!(one.peak, Some(-0.2));
        // the loud track counts for more than the quiet one
        let mixed = together(&[measured(-10.0, None), measured(-30.0, None)]).unwrap();
        assert!((mixed.lufs + 12.97).abs() < 0.01, "{}", mixed.lufs);
        assert_eq!(together(&[]), None);
    }
}
