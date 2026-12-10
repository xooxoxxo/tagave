//! What the engine reports: starts, positions, ends and failures.

use tagave_api::PlayEventKind;
use tagave_engine::{At, Curve, DeckCmd, DeckId, EngineEvent};
use tagave_proto::{Empty, ErrorBody, ErrorCode, EventBody, PlayState, TrackReason};

use super::decks::{Slot, Sound, Voice, fade};
use super::handover::Join;
use super::{MAX_FAILURES, Player};
use crate::errors::{Verdict, verdict};
use crate::fetch::Failure;
use crate::loader::is_short;

impl Player {
    pub(super) fn follow_engine(&mut self) {
        while let Some(event) = self.live.as_mut().and_then(|live| live.events.try_recv()) {
            self.follow(event);
        }
        if self.live.as_ref().is_some_and(|live| live.broken) {
            self.output_lost();
        }
    }

    fn is_on(voice: &Option<Voice>, deck: DeckId) -> bool {
        let slot = voice.as_ref().and_then(Voice::slot);
        slot.is_some_and(|slot| slot.deck == deck)
    }

    fn follow(&mut self, event: EngineEvent) {
        match event {
            EngineEvent::OutputLost => {
                if let Some(live) = &mut self.live {
                    live.broken = true;
                }
            }
            EngineEvent::Started { deck, .. } if Self::is_on(&self.next, deck) => {
                self.hand_over();
            }
            EngineEvent::Started { deck, .. } if Self::is_on(&self.cur, deck) => self.started(),
            EngineEvent::Position { deck, frame, at } if Self::is_on(&self.cur, deck) => {
                self.position(frame, at);
            }
            EngineEvent::Underrun { deck } if Self::is_on(&self.cur, deck) => {
                if let Some(slot) = self.cur.as_mut().and_then(Voice::slot_mut) {
                    slot.synced = false;
                }
                self.parts.hub.emit(&EventBody::Underrun(Empty {}));
            }
            EngineEvent::Ended { deck, .. } if Self::is_on(&self.cur, deck) => self.ended(),
            EngineEvent::Ended { deck, .. } => {
                let tail = self.live.as_mut().map(|live| &mut live.tail);
                let tail = tail.and_then(|tail| tail.take_if(|tail| tail.deck == deck));
                if let Some(tail) = tail {
                    self.drop_slot(tail);
                }
            }
            EngineEvent::SeekDone { deck, generation }
            | EngineEvent::SeekFailed { deck, generation } => {
                let voices = [&mut self.cur, &mut self.next].into_iter().flatten();
                let mut slots = voices.filter_map(Voice::slot_mut);
                if let Some(slot) = slots.find(|slot| slot.deck == deck)
                    && slot.seeking == Some(generation)
                {
                    slot.seeking = None;
                    slot.seek_failed = matches!(event, EngineEvent::SeekFailed { .. });
                }
            }
            _ => {}
        }
    }

    /// The current track sounds.
    fn started(&mut self) {
        let Some(cur) = &mut self.cur else { return };
        if let Some(slot) = cur.slot_mut() {
            slot.synced = false;
        }
        self.failures = 0;
        self.held = None;
        if !std::mem::replace(&mut cur.reported, true) {
            self.report(PlayEventKind::NowPlaying);
        }
        // listeners count on from here
        self.changed();
    }

    fn position(&mut self, frame: u64, at: u64) {
        let Some(cur) = &mut self.cur else { return };
        let Some(slot) = cur.slot_mut() else { return };
        if slot.seeking.is_some() {
            // from before the seek
            return;
        }
        let heard = frame.saturating_sub(slot.frame);
        let heard = heard as f64 * 1000.0 / f64::from(slot.rate);
        slot.frame = frame;
        slot.at = at;
        slot.synced = slot.playing && at > slot.since;
        cur.heard_ms += heard;
    }

    /// The current track played to its end. `whole`: the next one was started
    /// on its last frame, or fades in over the rest of it.
    fn completed(&mut self, whole: bool) {
        if let Some(cur) = &mut self.cur {
            if let Some(slot) = cur.slot_mut() {
                // the last position is from a moment before the end
                let end = slot.total.filter(|_| whole).unwrap_or(slot.decoded());
                let rest = end.saturating_sub(slot.frame);
                let rest = rest as f64 * 1000.0 / f64::from(slot.rate);
                slot.frame = slot.frame.max(end);
                cur.heard_ms += rest;
            }
            if cur.reported {
                self.report(PlayEventKind::Completed);
            }
        }
    }

    /// The next track, already on its deck, becomes the current one.
    /// With nothing stamped, it started late or just before it was called back.
    fn hand_over(&mut self) {
        let join = self.stamped.take();
        self.completed(join.is_some());
        let fading = join == Some(Join::Crossfade);
        let old = std::mem::replace(&mut self.cur, self.next.take());
        if let Some(Sound::On(mut old)) = old.map(|old| old.sound) {
            old.playing = false;
            match &mut self.live {
                // it fades out
                Some(live) if fading => live.tail = Some(old),
                _ => self.drop_slot(old),
            }
        }
        let playing = self.state == PlayState::Playing;
        if let Some(slot) = self.cur.as_mut().and_then(Voice::slot_mut) {
            slot.waiting = None;
            slot.playing = playing;
            let deck = slot.deck;
            // does nothing to a deck that already does it
            let cmd = if playing {
                DeckCmd::Start { ramp: true }
            } else {
                DeckCmd::Pause
            };
            self.send(deck, At::Now, cmd);
        }
        self.track_changed(TrackReason::Ended);
        self.started();
    }

    /// The current deck ran out of audio.
    fn ended(&mut self) {
        let Some(slot) = self.cur.as_ref().and_then(Voice::slot) else {
            return;
        };
        if slot.seeking.is_some() {
            // it ended before the seek reached it, and starts again there
            return;
        }
        let failure = slot.net.as_ref().and_then(|net| net.failure());
        // the network can fail on what follows the audio in the file
        let short = slot
            .total
            .is_none_or(|all| slot.frame + u64::from(slot.rate) < all);
        match failure.filter(|_| short) {
            Some(Failure::Api(err)) => {
                let body = match &self.session {
                    Some(session) => self.parts.accounts.failed(session, &err),
                    None => crate::errors::body(&err),
                };
                return match verdict(&err) {
                    Verdict::Track => self.track_failed(body),
                    _ => self.halt(body),
                };
            }
            Some(_) => return self.load_again("The file changed on the server"),
            None if slot.seek_failed => return self.load_again("Cannot seek in this track"),
            None => {}
        }
        if self.stopped_short(slot) {
            if let Some(file) = &slot.cached {
                // so that it is downloaded again
                let _ = std::fs::remove_file(file);
            }
            let why = "The audio ends before the track does";
            return self.track_failed(ErrorBody::new(ErrorCode::Server, why));
        }
        let ready = self.next.as_ref().and_then(Voice::slot).map(|b| b.deck);
        if let Some(deck) = ready {
            // a crossfade may be stamped for later
            self.send(deck, At::Now, DeckCmd::Cancel);
            self.send(deck, At::Now, fade(1.0, 0, Curve::Linear));
            self.send(deck, At::Now, DeckCmd::Start { ramp: false });
            self.stamped = None;
            return self.hand_over();
        }
        self.completed(false);
        if let Some(cur) = &mut self.cur {
            cur.reported = false;
        }
        self.go_on(TrackReason::Ended);
    }

    /// The audio that ended is much shorter than both the file and the library
    /// say. Either can be wrong by itself, so reaching one of them is enough.
    /// Both can be wrong in the same way when they guess from the bit rate:
    /// such a track has ended when all of its file was read.
    fn stopped_short(&self, slot: &Slot) -> bool {
        let uid = self.cur.as_ref().map(|cur| cur.uid);
        let entry = uid.and_then(|uid| self.queue.get(uid));
        let library = entry.and_then(|entry| entry.track.track.duration_ms);
        let (Some(file), Some(library)) = (slot.total, library) else {
            return false;
        };
        let has = slot.ms(slot.decoded());
        let read = slot.net.as_ref().is_some_and(|net| net.at_end());
        is_short(has, slot.ms(file)) && is_short(has, library) && !(slot.guessed && read)
    }

    /// Plays what comes after the current entry, or stops at the end.
    fn go_on(&mut self, reason: TrackReason) {
        let next = self.cur.as_ref().and_then(|cur| self.queue.next(cur.uid));
        if let Some(next) = next {
            // a failure is an event
            let _ = self.play_entry(next, reason);
            return;
        }
        self.leave();
        self.cur = None;
        self.set_state(PlayState::Stopped);
        self.track_changed(reason);
    }

    /// Loads the current track once more, at its place.
    fn load_again(&mut self, why: &str) {
        if self.cur.as_ref().is_some_and(|cur| cur.retried) {
            return self.halt(ErrorBody::new(ErrorCode::Server, why));
        }
        self.unload_current();
        if let Some(cur) = &mut self.cur {
            cur.retried = true;
        }
        self.sound();
    }

    fn unload_current(&mut self) {
        self.drop_next();
        self.end_fade();
        if let Some(mut cur) = self.cur.take() {
            cur.start_ms = cur.position_ms();
            let sound = std::mem::replace(&mut cur.sound, Sound::None);
            self.cur = Some(cur);
            self.drop_sound(sound);
        }
    }

    /// Stops with an error. The place is kept: `play` tries again.
    pub(super) fn halt(&mut self, why: ErrorBody) {
        self.unload_current();
        if let Some(cur) = &mut self.cur {
            cur.retried = false;
        }
        self.set_state(PlayState::Paused);
        self.moved();
        if why.code != ErrorCode::NotSignedIn {
            // everybody was told about that one
            self.parts.hub.error(why);
        }
        self.changed();
    }

    /// The current track cannot be played: on to the next one, unless too many
    /// failed in a row.
    pub(super) fn track_failed(&mut self, why: ErrorBody) {
        let Some(uid) = self.cur.as_ref().map(|cur| cur.uid) else {
            return;
        };
        let why = self.about(uid, why);
        self.queue.set_broken(uid, true);
        self.failures += 1;
        let more = self.queue.next(uid).is_some();
        if self.state != PlayState::Playing || self.failures >= MAX_FAILURES || !more {
            return self.halt(why);
        }
        self.parts.hub.error(why);
        self.go_on(TrackReason::Other);
    }

    /// The error with the track's title before it.
    pub(super) fn about(&self, uid: u64, mut why: ErrorBody) -> ErrorBody {
        if let Some(entry) = self.queue.get(uid) {
            why.message = format!("{}: {}", entry.track.track.title, why.message);
        }
        why
    }

    fn output_lost(&mut self) {
        let error = self
            .live
            .as_ref()
            .and_then(|live| live.engine.last_output_error());
        let message = error.map_or("The audio output stopped".into(), |err| err.to_string());
        self.close_output();
        if self.state == PlayState::Playing {
            self.set_state(PlayState::Paused);
            self.moved();
        }
        self.parts
            .hub
            .error(ErrorBody::new(ErrorCode::OutputLost, message));
        self.changed();
    }
}
