//! A play here, until the server has it.
//!
//! One that could not be sent is not simply sent again: meanwhile the person
//! may have played something elsewhere. The queue is read first, and what
//! another device wrote since the play stands.

use std::time::Duration;

use tagave_api::{ActiveDevice, QueueState, QueueWrite, WriteMode};
use tagave_proto::{PlayState, TrackReason};

use super::Player;
use super::shared::{ANY, NotDone, Wants};
use crate::clock::{iso, unix_ms};

/// A play that waited this long to be sent is as doubtful as a failed one.
const FRESH: Duration = Duration::from_secs(1);

/// Who had the server's queue, and its tracks.
pub(super) type Known = (String, Vec<String>);

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Stage {
    New,
    /// It failed, so the queue is read before it is sent again.
    Doubt,
    /// Nothing newer is on the server.
    Checked,
}

pub(super) struct Claim {
    n: u64,
    pub stage: Stage,
    /// When play was pressed, for the server and on the clock.
    at: i64,
    made: Duration,
    /// The server's queue as it was known then.
    revision: u64,
    known: Option<Known>,
    /// The queue was cleared since.
    pub cleared: bool,
}

impl Claim {
    pub fn wants(&self) -> Wants {
        match self.stage {
            Stage::Doubt => Wants::Check(self.n),
            _ => Wants::Claim(self.n),
        }
    }

    /// Whether the last write to `queue` is from before the play, as far as
    /// can be told. A device that plays goes on saving its place, which
    /// leaves its tracks as they were.
    fn is_newer_than(&self, queue: &QueueState, ids: &[String]) -> bool {
        let known = self.known.as_ref();
        queue.revision == self.revision
            || known.is_some_and(|(device, tracks)| {
                Some(device) == queue.device_id.as_ref() && tracks == ids
            })
            || queue
                .updated_at
                .as_ref()
                .is_some_and(|t| *t <= iso(self.at))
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
        let made = self.parts.clock.now();
        let s = &mut self.shared;
        if new || !s.holds {
            s.holds = true;
            s.claims += 1;
            s.claim = Some(Claim {
                n: s.claims,
                stage: Stage::New,
                at: unix_ms(),
                made,
                revision: s.revision,
                known: s.known.clone(),
                cleared: false,
            });
            // a read under way is from before it
            s.read = None;
            s.shown = None;
            self.parts.wakes.sync.notify_one();
        }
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
        match &mut s.claim {
            Some(claim) if !claim.cleared && s.handoff.is_none() => claim.stage = Stage::Doubt,
            claim => *claim = None,
        }
        self.parts.wakes.sync.notify_one();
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
        let me = self.me();
        let Some(claim) = &mut self.shared.claim else {
            return;
        };
        let theirs = ids(&queue);
        let mine = queue.device_id.as_ref() == Some(&me);
        let playing = self.state == PlayState::Playing;
        if mine && !theirs.is_empty() && theirs == self.queue.ids() {
            // it did arrive, and its answer got lost
            self.shared.read = None;
            self.shared.revision = queue.revision;
            self.shared.played = queue.revision;
            self.confirmed(queue.revision);
            return self.moved();
        }
        let newer = claim.is_newer_than(&queue, &theirs);
        let send = match &queue.device_id {
            Some(_) if mine => newer,
            // paused here: the other device keeps its music
            Some(_) => playing && newer,
            None => playing || claim.revision == 0,
        };
        if send {
            claim.stage = Stage::Checked;
            return;
        }
        self.shared.claim = None;
        self.shared.read = None;
        let cur = self.cur.as_ref().and_then(|cur| self.queue.get(cur.uid));
        let stays = cur.is_some_and(|entry| theirs.contains(&entry.track.track.local_track_id));
        if !(mine && stays) {
            self.lose();
        }
        self.adopt(queue);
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
        self.shared.known = Some((device, self.queue.ids()));
    }
}
