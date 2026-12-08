//! Loading tracks and putting them on the decks.

use tagave_engine::{At, Curve, DeckCmd, DeckId};
use tagave_proto::{ErrorBody, ErrorCode, PlayState};

use super::Player;
use super::decks::{Slot, Sound, Voice, fade, index};
use crate::cancel::CancelOnDrop;
use crate::config::Normalize;
use crate::errors;
use crate::loader::{Job, LoadError, Loaded, needs_opus};
use crate::loudness::LevelFor;

/// A track is loaded this long before its turn.
const LEAD_MS: u64 = 10_000;
/// The same for a transcode, which is downloaded whole first.
const OPUS_LEAD_MS: u64 = 60_000;
/// Tracks after the current one whose loudness is asked for along with it.
const COMING: usize = 20;

impl Player {
    /// Starts loading an entry. The output is open.
    pub(super) fn load(&mut self, uid: u64) -> Sound {
        let rate = self.live.as_ref().map_or(0, |live| live.engine.rate());
        let (Some(entry), Some(session)) = (self.queue.get(uid), &self.session) else {
            return Sound::None;
        };
        let id_of = |entry: &crate::queue::Entry| entry.track.track.local_track_id.clone();
        let at = self.queue.position(uid).unwrap_or(0);
        let entries = self.queue.entries();
        let same_album =
            |other: &&crate::queue::Entry| other.track.album_id == entry.track.album_id;
        let config = self.parts.config.read();
        let album = match config.normalize {
            Normalize::Album => entries.iter().filter(same_album).map(id_of).collect(),
            _ => Vec::new(),
        };
        self.loads += 1;
        let job = Job {
            id: self.loads,
            session: session.clone(),
            track: entry.track.track.clone(),
            rate,
            level: LevelFor {
                mode: config.normalize,
                track_id: id_of(entry),
                album_id: entry.track.album_id.clone(),
                album,
                coming: entries
                    .iter()
                    .skip(at + 1)
                    .take(COMING)
                    .map(id_of)
                    .collect(),
            },
            cache_max: config.cache_max.0,
            tuning: self.parts.tuning,
        };
        drop(config);
        Sound::Loading {
            id: self.loads,
            stop: job.start(&self.parts.rt, self.parts.player.clone()),
        }
    }

    pub(super) fn loaded(&mut self, id: u64, result: Result<Box<Loaded>, LoadError>) {
        let is_it = |voice: &&mut Voice| matches!(&voice.sound, Sound::Loading { id: loading, .. } if *loading == id);
        let is_next = self.next.as_mut().filter(|voice| is_it(voice)).is_some();
        let voices = [self.cur.as_mut(), self.next.as_mut()];
        let Some(voice) = voices.into_iter().flatten().find(is_it) else {
            // not wanted any more
            return;
        };
        let Sound::Loading { stop, .. } = std::mem::replace(&mut voice.sound, Sound::None) else {
            return;
        };
        match result {
            Ok(loaded) => voice.sound = Sound::Loaded(loaded, stop),
            Err(err) => {
                let uid = voice.uid;
                if is_next {
                    self.next = None;
                }
                self.load_failed(uid, is_next, &err);
            }
        }
    }

    fn load_failed(&mut self, uid: u64, is_next: bool, err: &LoadError) {
        let body = match (err, &self.session) {
            (LoadError::Cancelled, _) => return,
            (LoadError::Changed, _) => {
                ErrorBody::new(ErrorCode::Server, "The file changed on the server")
            }
            (LoadError::Api(err), Some(session)) => self.parts.accounts.failed(session, err),
            (LoadError::Api(err), None) => errors::body(err),
            (LoadError::Audio(why), _) => ErrorBody::new(ErrorCode::Server, why.clone()),
        };
        if body.code == ErrorCode::NotSignedIn {
            // `Msg::SignedOut` is on its way
            self.held = Some(uid);
        } else if !err.is_the_track() {
            if is_next {
                self.held = Some(uid);
            } else {
                self.halt(body);
            }
        } else if is_next {
            self.queue.set_broken(uid, true);
            self.parts.hub.error(self.about(uid, body));
        } else {
            self.track_failed(body);
        }
    }

    /// Puts loaded tracks on free decks, the current one first.
    pub(super) fn place_loaded(&mut self) {
        for next in [false, true] {
            let voice = if next { &self.next } else { &self.cur };
            if !matches!(
                voice,
                Some(Voice {
                    sound: Sound::Loaded(..),
                    ..
                })
            ) {
                continue;
            }
            let Some(deck) = self.free_deck() else { return };
            let voice = if next { &mut self.next } else { &mut self.cur };
            if let Some(mut voice) = voice.take() {
                if let Sound::Loaded(loaded, stop) =
                    std::mem::replace(&mut voice.sound, Sound::None)
                {
                    voice.sound = self.place(deck, *loaded, stop, voice.start_ms);
                }
                *(if next { &mut self.next } else { &mut self.cur }) = Some(voice);
            }
        }
    }

    fn free_deck(&self) -> Option<DeckId> {
        let live = self.live.as_ref()?;
        let voices = [&self.cur, &self.next].into_iter().flatten();
        let slots = voices.filter_map(Voice::slot).chain(&live.tail);
        let used: Vec<DeckId> = slots.map(|slot| slot.deck).collect();
        let free =
            |deck: &DeckId| !used.contains(deck) && live.engine.now() >= live.free_at[index(*deck)];
        [DeckId::A, DeckId::B].into_iter().find(free)
    }

    fn place(&mut self, deck: DeckId, loaded: Loaded, stop: CancelOnDrop, start_ms: u64) -> Sound {
        let Some(live) = &mut self.live else {
            return Sound::None;
        };
        live.broken |= live.engine.load(deck, loaded.source).is_err();
        let mut slot = Slot {
            deck,
            rate: live.engine.rate(),
            control: loaded.control,
            total: loaded.total,
            net: loaded.net,
            cached: loaded.cached,
            guessed: loaded.guessed,
            _stop: stop,
            from: 0,
            frame: 0,
            at: 0,
            synced: false,
            since: 0,
            seeking: None,
            seek_failed: false,
            waiting: Some(self.parts.clock.now()),
            playing: false,
        };
        let level = DeckCmd::Level {
            db: loaded.level_db,
        };
        self.send(deck, At::Now, level);
        // the last track on this deck may have faded out
        self.send(deck, At::Now, fade(1.0, 0, Curve::Linear));
        if start_ms > 0 {
            self.move_to(&mut slot, start_ms);
        }
        Sound::On(slot)
    }

    /// Loads the next track when its turn is near, and drops one that is not
    /// next any more.
    pub(super) fn prepare_next(&mut self) {
        let Some(cur) = &self.cur else { return };
        let wanted = self.queue.next(cur.uid);
        if self
            .next
            .as_ref()
            .is_some_and(|next| Some(next.uid) != wanted)
        {
            self.drop_next();
        }
        let fading = self.live.as_ref().is_none_or(|live| live.tail.is_some());
        let Some(uid) = wanted.filter(|uid| self.held != Some(*uid)) else {
            return;
        };
        if self.state == PlayState::Playing && self.next.is_none() && !fading && self.is_near(uid) {
            let sound = self.load(uid);
            self.next = Some(Voice {
                sound,
                ..Voice::new(uid)
            });
        }
    }

    /// The current track plays and ends soon enough to load `next`.
    fn is_near(&self, next: u64) -> bool {
        let Some(slot) = self.cur.as_ref().and_then(Voice::slot) else {
            return false;
        };
        let opus = self
            .queue
            .get(next)
            .is_some_and(|e| needs_opus(&e.track.track));
        let fade = u64::from(self.parts.config.read().crossfade_s) * 1000;
        let lead = fade + if opus { OPUS_LEAD_MS } else { LEAD_MS };
        let left = slot
            .total
            .map(|total| slot.ms(total.saturating_sub(slot.frame)));
        slot.waiting.is_none() && left.is_none_or(|left| left <= lead)
    }
}
