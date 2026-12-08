//! A play here, until the server has it.
//!
//! One rule: a play goes out at once, or the queue is read first and
//! [`Claim::decide`] goes by who has it, its revision and its age. A play that
//! goes on with the server's queue (`held`) is always read first, since another
//! device may have edited that queue unnoticed.
//!
//! | event                     | `Ready`            | `Sent`             | `Check`            |
//! |---------------------------|--------------------|--------------------|--------------------|
//! | pause, next               | goes on            | goes on            | goes on (1)        |
//! | play from paused, album   | a new claim        | a new claim        | a new claim        |
//! | edit here                 | after the claim    | after the claim    | after the claim    |
//! | another device's edit     | noted              | noted              | noted              |
//! | its save                  | noted              | noted              | noted              |
//! | its play, heard           | `Check` at once    | the answer tells   | read again at once |
//! | its play, unheard         | written over       | written over       | `decide`           |
//! | transfer, server handoff  | dropped            | goes before it (2) | dropped            |
//! | clear                     | sent within 5 s    | a read tells       | dropped            |
//! | sign-out                  | dropped            | dropped            | dropped            |
//! | failed write, lost answer | -                  | `Check` (5)        | -                  |
//! | an older play got through | noted              | noted              | noted              |
//! | refused write             | -                  | dropped            | -                  |
//! | failed read               | -                  | -                  | tried again (3)    |
//! | old back-off              | skipped            | -                  | skipped (4)        |
//! | over 5 s, also asleep     | `Check`            | -                  | `decide` by age    |
//!
//! 1. Paused, it leaves another device's queue alone.
//! 2. If the write fails, the claim is dropped.
//! 3. After another device's play was heard, that one has the music.
//! 4. Not after this claim's own failure.
//! 5. At once if another device's play was heard: both play until then.

use std::time::Duration;

use tagave_api::{ActiveDevice, QueueContext, QueueState, QueueWrite, WriteMode};
use tagave_proto::{PlayState, TrackReason};

use super::Player;
use super::shared::{ANY, NotDone, Shared, Wants};

/// A play that waited longer than this to be sent is as doubtful as a failed
/// one. After a wake the first call is often slow, and a browser that plays
/// saves its place every 10 s, which makes its play look new.
const FRESH: Duration = Duration::from_secs(5);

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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stage {
    /// To be sent. Nothing newer was on the server at this time.
    Ready(Duration),
    Sent,
    /// The queue is read first.
    Check,
}

/// What a queue that was read means for the claim.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Verdict {
    /// The server has it already.
    Confirm,
    Send,
    /// The queue is this device's, with changes: they are kept.
    Merge,
    /// The server's queue stands, and the music here stops.
    Yield,
}

/// What is here when the queue was read.
struct Here<'a> {
    me: &'a str,
    ids: &'a [String],
    playing: bool,
    /// Another device's play was heard since the one here.
    heard: bool,
    now: Duration,
}

pub(super) struct Claim {
    /// Changes when a read under way is too old.
    n: u64,
    stage: Stage,
    /// When play was pressed. Times here count sleep.
    pressed: Duration,
    /// It goes on with the server's queue.
    held: bool,
    /// The server's queue as it was known then.
    revision: u64,
    /// Up to this revision every later write was heard of, and none was a
    /// play.
    heard: u64,
    known: Option<Known>,
    /// The queue was cleared since.
    cleared: bool,
}

impl Claim {
    pub fn wants(&self) -> Wants {
        match self.stage {
            Stage::Check => Wants::Check(self.n),
            _ => Wants::Claim(self.n),
        }
    }

    /// Another write that is no play.
    pub fn note(&mut self, revision: u64) {
        if revision == self.heard + 1 {
            self.heard = revision;
        }
    }

    /// This device wrote the queue, so nobody else has it.
    pub fn saved(&mut self, revision: u64) {
        self.heard = revision;
    }

    /// The play before this one got through, as `revision`.
    fn older_done(&mut self, revision: u64) {
        // after a clear the revisions start again
        if !self.cleared {
            self.heard = self.heard.max(revision);
        }
    }

    fn decide(&self, queue: &QueueState, theirs: &[String], here: &Here) -> Verdict {
        let newer = self.is_newer_than(queue, theirs, here);
        let fresh = here.now.saturating_sub(self.pressed) <= FRESH;
        let send = match queue.device_id.as_deref() {
            Some(id) if id == here.me => {
                if self.held && theirs.is_empty() {
                    return Verdict::Yield;
                }
                if theirs == here.ids {
                    return Verdict::Confirm;
                }
                // an emptied queue is nobody's newer play
                if self.held || !(newer || theirs.is_empty()) {
                    return Verdict::Merge;
                }
                true
            }
            // paused here: the other device keeps its music
            Some(_) => here.playing && (newer || (self.held && fresh && !here.heard)),
            None => !self.cleared && (here.playing || self.revision == 0),
        };
        if send { Verdict::Send } else { Verdict::Yield }
    }

    /// Whether nobody played since the play here, as far as can be told. A
    /// device that plays goes on saving its place, and an edit is no play.
    ///
    /// A known limit: the same device playing the same tracks again looks like
    /// a saved place, unless its play was heard of.
    fn is_newer_than(&self, queue: &QueueState, theirs: &[String], here: &Here) -> bool {
        let since = here.now.saturating_sub(self.pressed).as_millis() as i64;
        let known = self.known.as_ref().filter(|_| !here.heard);
        queue.revision == self.revision
            || queue.revision == self.heard
            || known.is_some_and(|known| known.is_still(queue, theirs))
            // the age lacks up to a second: in doubt the other play is newer
            || queue.age_ms.is_some_and(|age| age >= since)
    }
}

impl Shared {
    fn new_claim(&mut self, held: bool, now: Duration) {
        self.holds = true;
        self.claims += 1;
        self.claim = Some(Claim {
            n: self.claims,
            stage: if held {
                Stage::Check
            } else {
                Stage::Ready(now)
            },
            pressed: now,
            held,
            revision: self.revision,
            heard: self.revision,
            known: self.known.clone(),
            cleared: false,
        });
        // what was heard or is being read is from before it
        self.meanwhile = None;
        self.read = None;
        self.shown = None;
    }

    /// The claim to write now, if that needs no read.
    fn send_claim(&mut self, now: Duration) -> Option<u64> {
        let claim = self.claim.as_mut()?;
        match claim.stage {
            Stage::Ready(since) if now.saturating_sub(since) <= FRESH => {
                claim.stage = Stage::Sent;
                Some(claim.n)
            }
            _ => {
                self.check_claim();
                None
            }
        }
    }

    /// It was not sent, or the answer got lost. A clear or a handoff came
    /// later and goes first.
    fn check_claim(&mut self) {
        let handed = self.handoff.is_some();
        match &mut self.claim {
            Some(claim) if !claim.cleared && !handed => claim.stage = Stage::Check,
            claim => *claim = None,
        }
    }

    /// Another device played. Once the claim is sent, the answer tells which
    /// came last. Before that a read does: this can be old news.
    pub fn claim_heard(&mut self, revision: u64) {
        self.meanwhile = Some(revision);
        if let Some(claim) = self.claim.as_mut().filter(|c| c.stage != Stage::Sent) {
            self.claims += 1;
            claim.n = self.claims;
            claim.stage = Stage::Check;
        }
    }

    pub fn claim_cleared(&mut self) {
        self.meanwhile = None;
        self.claim.take_if(|claim| claim.stage == Stage::Check);
        if let Some(claim) = &mut self.claim {
            claim.cleared = true;
            // the revisions start again
            (claim.revision, claim.heard, claim.known) = (0, 0, None);
        }
    }

    /// Another device sends its music here.
    pub fn claim_handed(&mut self) {
        self.meanwhile = None;
        self.claim.take_if(|claim| claim.stage != Stage::Sent);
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
        let now = self.parts.clock.with_sleep();
        self.shared.new_claim(held, now);
        self.parts.wakes.sync.notify_one();
    }

    pub(super) fn claim_write(&mut self) -> Option<(u64, QueueWrite)> {
        let n = self.shared.send_claim(self.parts.clock.with_sleep())?;
        Some((n, self.write(&self.queue, self.index(), WriteMode::Play)))
    }

    /// The queue could not be read for [`Wants::Check`]. Two devices must not
    /// play on until it can.
    pub(super) fn unchecked(&mut self, n: u64) {
        if self.wants() == Wants::Check(n) && self.shared.meanwhile.is_some() {
            self.taken_meanwhile(ANY);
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
                } else if let Some(claim) = &mut self.shared.claim {
                    claim.older_done(revision);
                }
            }
            Err(_) if !newest => {}
            // a play elsewhere also ends a handoff
            Err(why)
                if self.shared.meanwhile.is_some()
                    && (matches!(why, NotDone::No) || self.shared.is_handed()) =>
            {
                self.taken_meanwhile(ANY);
            }
            Err(NotDone::No) => self.shared.claim = None,
            Err(NotDone::Later) => {
                self.shared.check_claim();
                if let Some(other) = self.shared.meanwhile {
                    // read without waiting for the back-off
                    self.shared.claim_heard(other);
                }
            }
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
        let meanwhile = self.shared.meanwhile;
        if let Some(other) = meanwhile.filter(|other| *other > queue.revision) {
            return self.taken_meanwhile(other);
        }
        let now = self.parts.clock.with_sleep();
        let playing = self.state == PlayState::Playing;
        let (me, ours, theirs) = (self.me(), self.queue.ids(), ids(&queue));
        let Some(claim) = &mut self.shared.claim else {
            return;
        };
        let here = Here {
            me: &me,
            ids: &ours,
            playing,
            heard: meanwhile.is_some(),
            now,
        };
        match claim.decide(&queue, &theirs, &here) {
            Verdict::Confirm => {
                self.shared.reached(queue.revision);
                self.shared.played = queue.revision;
                self.confirmed(queue.revision);
                self.moved();
            }
            Verdict::Send => {
                claim.stage = Stage::Ready(now);
                self.shared.meanwhile = None;
            }
            Verdict::Merge => {
                self.shared.claim = None;
                self.shared.meanwhile = None;
                self.shared.reached(queue.revision);
                let cur = self.cur.as_ref().and_then(|cur| self.queue.get(cur.uid));
                let id = cur.map(|entry| &entry.track.track.local_track_id);
                let stays = id.is_some_and(|id| theirs.contains(id));
                if !stays {
                    self.lose();
                }
                let (index, place) = (queue.index, queue.position_ms);
                self.adopt(queue);
                if !stays && playing {
                    // the track was taken out: the music goes on after it
                    let index = usize::try_from(index).unwrap_or(0);
                    if let Some(uid) = self.queue.playable_from(index) {
                        let place = if self.queue.position(uid) == Some(index) {
                            place
                        } else {
                            0
                        };
                        // a failure is told by the player itself
                        let _ = self.play_from(uid, place, TrackReason::Other);
                    }
                }
                self.moved();
            }
            Verdict::Yield => {
                self.shared.reached(queue.revision);
                self.lose();
                self.adopt(queue);
            }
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

#[cfg(test)]
mod tests;
