//! A play here, until the server has it.
//!
//! One that could not be sent is not simply sent again: meanwhile the person
//! may have played something elsewhere. The queue is read first, and what
//! another device wrote since the play stands.

use std::time::Duration;

use tagave_api::{ActiveDevice, QueueContext, QueueState, QueueWrite, WriteMode};
use tagave_proto::{PlayState, TrackReason};

use super::Player;
use super::shared::{ANY, NotDone, Wants};

/// A play that waited this long to be sent is as doubtful as a failed one.
const FRESH: Duration = Duration::from_secs(1);

/// The server's queue as it was: who had it, and what was in it.
#[derive(Clone)]
pub(super) struct Known {
    pub device: String,
    pub context: Option<QueueContext>,
    pub ids: Vec<String>,
}

impl Known {
    /// The same queue, if perhaps edited: still that device's, with the same
    /// origin and most of its tracks.
    fn is_still(&self, queue: &QueueState, ids: &[String]) -> bool {
        let left = self.ids.iter().filter(|id| ids.contains(id)).count();
        queue.device_id.as_ref() == Some(&self.device)
            && queue.context == self.context
            && (left * 2 > self.ids.len() || ids == self.ids)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Stage {
    New,
    /// This device had the queue already. Another one may have edited it
    /// unnoticed, so it is read and not written over.
    Held,
    /// It failed, so the queue is read before it is sent again.
    Doubt,
    /// Nothing newer is on the server.
    Checked,
}

pub(super) struct Claim {
    n: u64,
    pub stage: Stage,
    /// When play was pressed, also counting sleep.
    made: Duration,
    pressed: Duration,
    /// It goes on with the server's queue.
    held: bool,
    /// The server's queue as it was known then.
    revision: u64,
    /// Up to this revision every later write was heard of, and none was a
    /// play.
    pub heard: u64,
    known: Option<Known>,
    /// The queue was cleared since.
    pub cleared: bool,
}

impl Claim {
    pub fn wants(&self) -> Wants {
        match self.stage {
            Stage::Held | Stage::Doubt => Wants::Check(self.n),
            _ => Wants::Claim(self.n),
        }
    }

    /// Whether nobody played since the play here, as far as can be told. A
    /// device that plays goes on saving its place, and an edit is no play.
    ///
    /// A known limit: the same device playing the same tracks again looks like
    /// a saved place, unless its play was heard of.
    fn is_newer_than(&self, queue: &QueueState, ids: &[String], now: Duration) -> bool {
        let since = now.saturating_sub(self.pressed).as_millis() as i64;
        queue.revision == self.revision
            || queue.revision == self.heard
            || self.known.as_ref().is_some_and(|known| known.is_still(queue, ids))
            // the age lacks up to a second: in doubt the other play is newer
            || queue.age_ms.is_some_and(|age| age >= since)
    }
}

pub(super) fn ids(queue: &QueueState) -> Vec<String> {
    let items = queue.items.iter();
    items
        .map(|item| item.track.track.local_track_id.clone())
        .collect()
}

impl Player {
    /// Music starts here: the queue is this device's. `new`: whatever the
    /// server thinks.
    pub(super) fn own(&mut self, new: bool) {
        if new || !self.shared.holds {
            self.claim(false);
        }
    }

    /// Play was pressed while nothing played, or over a handoff. What this
    /// device already had is gone on with.
    pub(super) fn own_again(&mut self) {
        let s = &self.shared;
        // a play that the server never got is not its queue
        let same = s.claim.as_ref().is_none_or(|claim| claim.held);
        self.claim(s.holds && same && !s.is_handed());
    }

    fn claim(&mut self, held: bool) {
        let clock = &self.parts.clock;
        let (made, pressed) = (clock.now(), clock.with_sleep());
        let s = &mut self.shared;
        s.holds = true;
        s.claims += 1;
        s.claim = Some(Claim {
            n: s.claims,
            stage: if held { Stage::Held } else { Stage::New },
            made,
            pressed,
            held,
            revision: s.revision,
            heard: s.revision,
            known: s.known.clone(),
            cleared: false,
        });
        // a read under way is from before it
        s.read = None;
        s.shown = None;
        self.parts.wakes.sync.notify_one();
    }

    pub(super) fn claim_write(&mut self) -> Option<(u64, QueueWrite)> {
        let now = self.parts.clock.now();
        let claim = self.shared.claim.as_ref()?;
        if claim.stage == Stage::New && now.saturating_sub(claim.made) > FRESH {
            self.doubt();
            return None;
        }
        let write = self.write(&self.queue, self.index(), WriteMode::Play);
        Some((claim.n, write))
    }

    /// The claim did not get through. What came after it goes first.
    fn doubt(&mut self) {
        let s = &mut self.shared;
        if s.meanwhile.is_some() {
            return self.taken_meanwhile(ANY);
        }
        match &mut s.claim {
            Some(claim) if !claim.cleared && s.handoff.is_none() => claim.stage = Stage::Doubt,
            claim => *claim = None,
        }
        self.parts.wakes.sync.notify_one();
    }

    /// The queue could not be read for [`Wants::Check`].
    pub(super) fn unchecked(&mut self, n: u64) {
        let claim = self.shared.claim.as_ref();
        if claim.is_some_and(|claim| claim.n == n && claim.stage == Stage::Held) {
            self.doubt();
        }
    }

    /// The answer to [`Player::claim_write`].
    pub(super) fn claimed(&mut self, n: u64, answer: Result<u64, NotDone>) {
        let newest = self.shared.claim.as_ref().is_some_and(|c| c.n == n);
        match answer {
            Ok(revision) => {
                self.shared.reached(revision);
                self.shared.played = revision;
                self.shared.known = None;
                if newest {
                    self.confirmed(revision);
                }
            }
            Err(_) if newest && self.shared.meanwhile.is_some() => self.taken_meanwhile(ANY),
            Err(NotDone::No) if newest => self.shared.claim = None,
            Err(NotDone::Later) if newest => self.doubt(),
            Err(_) => {}
        }
    }

    fn confirmed(&mut self, revision: u64) {
        self.note_known(self.me());
        let device_id = self.me();
        let s = &mut self.shared;
        s.claim = None;
        match s.meanwhile.take().filter(|other| *other > revision) {
            Some(other) => self.taken_meanwhile(other),
            None => {
                s.active = Some(ActiveDevice {
                    device_id,
                    revision,
                });
            }
        }
    }

    /// The queue read for [`Wants::Check`].
    pub(super) fn checked(&mut self, n: u64, queue: QueueState) {
        if self.wants() != Wants::Check(n) {
            return;
        }
        let (me, now) = (self.me(), self.parts.clock.with_sleep());
        let Some(claim) = &mut self.shared.claim else {
            return;
        };
        let theirs = ids(&queue);
        let mine = queue.device_id.as_ref() == Some(&me);
        let playing = self.state == PlayState::Playing;
        // only what was written after this read is still to be read
        let read = self.shared.read.filter(|read| *read != ANY);
        let read = read.filter(|read| *read > queue.revision);
        if mine && !theirs.is_empty() && theirs == self.queue.ids() {
            // nothing changed, or it did arrive and its answer got lost
            self.shared.read = read;
            self.shared.revision = queue.revision;
            self.shared.played = queue.revision;
            self.confirmed(queue.revision);
            return self.moved();
        }
        let (stage, newer) = (claim.stage, claim.is_newer_than(&queue, &theirs, now));
        let send = match &queue.device_id {
            // edited: that is kept
            Some(_) if mine && claim.held => false,
            Some(_) if mine => newer,
            // paused here: the other device keeps its music
            Some(_) => playing && (newer || stage == Stage::Held),
            None => !claim.cleared && (playing || claim.revision == 0),
        };
        if send {
            claim.stage = Stage::Checked;
            return;
        }
        let goes_on = claim.held && (stage == Stage::Held || newer);
        self.shared.claim = None;
        self.shared.read = read;
        let cur = self.cur.as_ref().and_then(|cur| self.queue.get(cur.uid));
        let stays = cur.is_some_and(|entry| theirs.contains(&entry.track.track.local_track_id));
        if !(mine && (stays || goes_on)) {
            self.lose();
        }
        self.adopt(queue);
        if self.shared.holds {
            self.moved();
        }
    }

    /// Another device played after the play here.
    pub(super) fn taken_meanwhile(&mut self, revision: u64) {
        self.lose();
        self.shared.read_after(revision);
        self.follow_place(false);
        self.show(TrackReason::Transfer);
    }

    /// The server has the queue as it is here, played by `device`.
    pub(super) fn note_known(&mut self, device: String) {
        self.shared.known = Some(Known {
            device,
            context: self.queue.context.clone(),
            ids: self.queue.ids(),
        });
    }
}
