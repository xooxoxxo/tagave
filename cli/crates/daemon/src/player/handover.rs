//! From one track to the next: the next deck's start is stamped on the exact
//! frame a moment ahead, and called back when something changes before it.

use tagave_engine::{At, Curve, DeckCmd};
use tagave_proto::PlayState;

use super::Player;
use super::decks::{Slot, Voice, fade};

/// How one track follows another.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Join {
    Gapless,
    Crossfade,
}

impl Player {
    /// Gapless: the next track starts on the frame after the last one. With
    /// `crossfade` set, tracks that do not follow each other on an album
    /// overlap instead, at equal power.
    pub(super) fn stamp_handover(&mut self) {
        let (Some(cur), Some(next), Some(live)) = (&self.cur, &self.next, &self.live) else {
            return;
        };
        let (Some(a), Some(b)) = (cur.slot(), next.slot()) else {
            return;
        };
        let ready = a.playing && a.synced && b.has(u64::from(b.rate / 10));
        if self.stamped.is_some()
            || self.state != PlayState::Playing
            || !ready
            || live.tail.is_some()
        {
            return;
        }
        let rate = u64::from(a.rate);
        let now = live.engine.now();
        // 1.5 s ahead: many ticks, and few changes of mind
        let soon = |at: u64| at <= now + rate * 3 / 2;
        let time_of = |frame: u64| a.at + frame.saturating_sub(a.frame);

        let overlap = self.overlap(cur, next, a, b);
        if overlap > 0
            && let Some(total) = a.total
        {
            let end = time_of(total);
            // a next track that came late gets a shorter fade
            let start = (end - overlap.min(end)).max(now + rate / 20);
            if !soon(start) {
                return;
            }
            let frames = end.saturating_sub(start);
            if frames >= rate / 50 {
                let (a, b, frames) = (a.deck, b.deck, frames as u32);
                let at = At::Sample(start);
                self.send(b, at, fade(0.0, 0, Curve::Linear));
                self.send(b, at, fade(1.0, frames, Curve::EqualPowerIn));
                self.send(b, at, DeckCmd::Start { ramp: false });
                self.send(a, at, fade(0.0, frames, Curve::EqualPowerOut));
                self.stamped = Some(Join::Crossfade);
                return;
            }
        }
        // All of it is decoded, so nothing can delay its last frame. Until
        // then, and for a length that is unknown, `Ended` starts the next one.
        if let Some(end) = a.end().map(time_of).filter(|end| soon(*end)) {
            let (deck, at) = (b.deck, At::Sample(end));
            self.send(deck, at, fade(1.0, 0, Curve::Linear));
            self.send(deck, at, DeckCmd::Start { ramp: false });
            self.stamped = Some(Join::Gapless);
        }
    }

    /// How many frames the two tracks overlap: at most half of either.
    fn overlap(&self, cur: &Voice, next: &Voice, a: &Slot, b: &Slot) -> u64 {
        if self.queue.continues(cur.uid, next.uid) {
            return 0;
        }
        let wanted = u64::from(self.parts.config.read().crossfade_s) * u64::from(a.rate);
        let half = |slot: &Slot| slot.total.map_or(u64::MAX, |total| total / 2);
        wanted.min(half(a)).min(half(b))
    }

    /// Takes back a stamped start. If its frame has just passed, `Started`
    /// arrives and the next track becomes the current one after all.
    pub(super) fn call_back_handover(&mut self) {
        if self.stamped.take().is_none() {
            return;
        }
        // the next deck first: the other order could leave it playing alone
        if let Some(b) = self.next.as_ref().and_then(Voice::slot) {
            let (b, frames) = (b.deck, b.rate / 10);
            self.send(b, At::Now, DeckCmd::Cancel);
            self.send(b, At::Now, DeckCmd::Pause);
            self.send(b, At::Now, fade(1.0, frames, Curve::Linear));
        }
        if let Some(a) = self.cur.as_ref().and_then(Voice::slot) {
            let (a, frames) = (a.deck, a.rate / 10);
            self.send(a, At::Now, DeckCmd::Cancel);
            self.send(a, At::Now, fade(1.0, frames, Curve::Linear));
        }
    }

    pub(super) fn drop_next(&mut self) {
        self.call_back_handover();
        if let Some(next) = self.next.take() {
            self.silence(next);
        }
    }

    /// Ends a crossfade early: the old track goes, the new one comes up.
    pub(super) fn end_fade(&mut self) {
        let Some(tail) = self.live.as_mut().and_then(|live| live.tail.take()) else {
            return;
        };
        self.drop_slot(tail);
        if let Some(cur) = self.cur.as_ref().and_then(Voice::slot) {
            let (deck, frames) = (cur.deck, cur.rate / 10);
            self.send(deck, At::Now, fade(1.0, frames, Curve::Linear));
        }
    }
}
