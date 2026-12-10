//! Changes to the queue's entries. The queue is the person's, whichever device
//! plays it: a change is worked out here, written by `sync`, and made here
//! once the server has it. An error means that nothing was done.

use std::sync::Arc;

use tagave_api::{Origin, QUEUE_MAX_ITEMS, QueueContext, QueueTrack, QueueWrite, WriteMode};
use tagave_proto::{ErrorBody, ErrorCode, PlayState, QueueMoveArgs, QueueRemoveArgs, TrackReason};

use super::commands::{busy, not_found, why_not};
use super::decks::Voice;
use super::{Added, Player};
use crate::items::Found;
use crate::queue::{Entry, Queue};
use crate::session::Session;

#[derive(Clone)]
pub(crate) enum Edit {
    Add {
        turn: u64,
        session: Arc<Session>,
        found: Arc<Found>,
        next: bool,
    },
    Remove(QueueRemoveArgs),
    Move(QueueMoveArgs),
    /// The same two, by entry: made again on a queue that changed, they still
    /// mean the tracks that were asked for.
    RemoveThese(Vec<u64>),
    MoveTo(u64, u64),
    /// With the command's turn.
    Clear(u64),
    /// What is left of a clear while another device plays: its track stays.
    ClearRest,
}

/// What an edit needs.
pub(crate) enum Plan {
    /// Nothing, or nothing more.
    Done(Option<Added>),
    /// With the edit to make again when the queue changed meanwhile.
    Write(Edit, Box<QueueWrite>, Change, Option<Added>),
    /// A clear only applies to this device and server revision.
    Delete(Change, u64, String),
    /// An edit that leaves no entry: the empty queue is written at the
    /// revision it was planned on, so that the server refuses it when the
    /// queue changed meanwhile. It is not deleted. With the edit to make
    /// again.
    Empty(Edit, Box<QueueWrite>, Change),
}

/// The queue that an edit leads to, `None` for no queue.
pub(crate) struct Change {
    /// [`Queue::changes`] of the queue it was worked out from.
    pub over: u64,
    pub queue: Option<Box<Queue>>,
}

impl Player {
    /// Plays these tracks here, in place of the queue.
    pub(super) fn play_new(
        &mut self,
        turn: u64,
        session: Arc<Session>,
        found: Found,
        context: Option<QueueContext>,
    ) -> Result<Added, ErrorBody> {
        let of = self.check_tracks(&session, &found, turn, self.turn, QUEUE_MAX_ITEMS)?;
        self.turn = turn;
        self.emptied = turn;
        self.leave();
        self.cur = None;
        self.session = Some(session);
        self.failures = 0;
        self.queue.replace(found.tracks, &Origin::Context, context);
        self.start_queue(turn < self.quiet)?;
        Ok(Added {
            tracks: self.queue.entries().len() as u32,
            of,
        })
    }

    /// Returns how many tracks there are. One of the first `room`, those
    /// that will be queued, must be playable; with no room the caller says
    /// that the queue is full.
    fn check_tracks(
        &self,
        session: &Arc<Session>,
        found: &Found,
        turn: u64,
        newest: u64,
        room: usize,
    ) -> Result<u32, ErrorBody> {
        if !self.parts.accounts.is_current(session) {
            return Err(ErrorBody::new(ErrorCode::NotSignedIn, "Not signed in"));
        }
        if turn < newest {
            return Err(busy("Something else was played or stopped since"));
        }
        let queued = &found.tracks[..found.tracks.len().min(room)];
        if room > 0 && !queued.iter().any(|track| track.track.available) {
            return Err(not_found(why_not(queued)));
        }
        Ok(found.tracks.len() as u32)
    }

    /// Plays a queue that was just filled. `quiet`: someone paused since it
    /// was asked for, so it waits for the next `play`.
    fn start_queue(&mut self, quiet: bool) -> Result<(), ErrorBody> {
        self.own(true);
        self.pressed();
        self.new_queue_id();
        self.queue_changed();
        match self.queue.playable_from(0) {
            Some(first) if quiet => {
                self.cur = Some(Voice::new(first));
                self.set_state(PlayState::Paused);
                self.track_changed(TrackReason::Play);
                Ok(())
            }
            Some(first) => self.play_entry(first, TrackReason::Play),
            None => Ok(()),
        }
    }

    pub(super) fn plan(&mut self, edit: Edit) -> Result<Plan, ErrorBody> {
        let over = self.queue.changes();
        let uid = |index: &u32| self.queue.entries()[*index as usize].uid;
        let mut added = None;
        let mut queue = self.queue.clone();
        let cur = self.cur.as_ref().map(|cur| cur.uid);
        let mut again = edit.clone();
        match &edit {
            Edit::Add {
                turn,
                session,
                found,
                next,
            } => {
                let room = match queue.is_empty() {
                    true => QUEUE_MAX_ITEMS,
                    false => queue.room(),
                };
                let of = self.check_tracks(session, found, *turn, self.emptied, room)?;
                if queue.is_empty() {
                    return self.add_first(*turn, session.clone(), &found.tracks, of);
                }
                if queue.room() == 0 {
                    return Err(busy("The queue is full"));
                }
                added = Some(Added {
                    tracks: of.min(queue.room() as u32),
                    of,
                });
                let cur = cur.and_then(|uid| queue.position(uid)).filter(|_| *next);
                let at = cur.map_or(queue.entries().len(), |cur| cur + 1);
                queue.insert(at, found.tracks.clone(), &Origin::Queued);
            }
            Edit::Remove(args) => {
                self.check(args.revision, &args.indexes)?;
                let these: Vec<_> = args.indexes.iter().map(uid).collect();
                self.remove_from(&mut queue, &these)?;
                if args.revision.is_none() {
                    again = Edit::RemoveThese(these);
                }
            }
            Edit::RemoveThese(these) => {
                if !these.iter().any(|uid| queue.get(*uid).is_some()) {
                    return Ok(Plan::Done(None));
                }
                self.remove_from(&mut queue, these)?;
            }
            Edit::Move(args) => {
                self.check(args.revision, &[args.from, args.to])?;
                if args.from == args.to {
                    return Ok(Plan::Done(None));
                }
                queue.move_entry(args.from as usize, args.to as usize);
                if args.revision.is_none() {
                    again = Edit::MoveTo(uid(&args.from), uid(&args.to));
                }
            }
            Edit::MoveTo(from, to) => {
                let (Some(from), Some(to)) = (queue.position(*from), queue.position(*to)) else {
                    return Err(busy("The queue changed"));
                };
                queue.move_entry(from, to);
            }
            Edit::Clear(turn) => {
                self.turn = self.turn.max(*turn);
                self.emptied = self.emptied.max(*turn);
                if self.remote().is_some() && self.cur.is_some() {
                    return self.plan(Edit::ClearRest);
                }
                let owner = self
                    .shared
                    .known
                    .as_ref()
                    .map(|k| k.device.clone())
                    .unwrap_or_else(|| self.me());
                return Ok(Plan::Delete(
                    Change { over, queue: None },
                    self.shared.revision,
                    owner,
                ));
            }
            Edit::ClearRest => {
                if queue.entries().len() <= 1 {
                    return Ok(Plan::Done(None));
                }
                let entries = queue.entries().iter().map(|entry| entry.uid);
                let others: Vec<_> = entries.filter(|uid| Some(*uid) != cur).collect();
                queue.remove(&indexes(&queue, &others));
            }
        }
        let mode = match self.shared.holds {
            true => WriteMode::Save,
            false => WriteMode::Edit,
        };
        if queue.is_empty() {
            let write = Box::new(self.write(&queue, -1, mode));
            return Ok(Plan::Empty(again, write, Change { over, queue: None }));
        }
        let at = |uid| queue.position(uid);
        let kept = cur.and_then(at);
        let index = kept.or_else(|| at(self.successor(&queue)?));
        let mut write = self.write(&queue, index.map_or(-1, |at| at as i32), mode);
        if kept.is_none() {
            // another entry, which starts from its beginning
            write.position_ms = 0;
        }
        let queue = Some(Box::new(queue));
        Ok(Plan::Write(
            again,
            Box::new(write),
            Change { over, queue },
            added,
        ))
    }

    fn remove_from(&self, queue: &mut Queue, these: &[u64]) -> Result<(), ErrorBody> {
        // a browser keeps what it plays, and would bring it back
        if let (Some(cur), Some(device)) = (&self.cur, self.remote())
            && these.contains(&cur.uid)
        {
            return Err(busy(&format!("{}: playing this track", device.state.name)));
        }
        queue.remove(&indexes(queue, these));
        Ok(())
    }

    /// Tracks added to no queue are played. Without a sound device nothing is
    /// added.
    fn add_first(
        &mut self,
        turn: u64,
        session: Arc<Session>,
        tracks: &[QueueTrack],
        of: u32,
    ) -> Result<Plan, ErrorBody> {
        let quiet = turn < self.quiet;
        if !quiet {
            self.begin_output()?;
        }
        self.session = Some(session);
        self.queue.insert(0, tracks.to_vec(), &Origin::Queued);
        self.start_queue(quiet)?;
        Ok(Plan::Done(Some(Added {
            tracks: self.queue.entries().len() as u32,
            of,
        })))
    }

    /// The entry that plays in place of the current one when `queue` has no
    /// longer got that: the next one that stays.
    fn successor(&self, queue: &Queue) -> Option<u64> {
        let from = usize::try_from(self.index()).ok()?;
        let mut rest = self.queue.entries().iter().skip(from);
        let stays = |entry: &&Entry| entry.playable() && queue.get(entry.uid).is_some();
        rest.find(stays).map(|entry| entry.uid)
    }

    /// The server has this queue: the same here, whatever plays by now.
    pub(super) fn edited(&mut self, queue: Option<Box<Queue>>) {
        let Some(queue) = queue else {
            return self.clear();
        };
        let cur = self.cur.as_ref().map(|cur| cur.uid);
        let gone = cur.is_some_and(|uid| queue.get(uid).is_none());
        let successor = self.successor(&queue).filter(|_| gone);
        let mut entries = queue.entries().iter().map(|entry| entry.uid);
        let first = entries.find(|uid| self.queue.get(*uid).is_none());
        if gone {
            self.leave();
            self.cur = None;
        }
        self.queue.become_planned(*queue);
        self.queue_changed();
        if !gone {
            if self.cur.is_none() && first.is_some() {
                // played to its end: `play` goes on with the new ones
                self.cur = first.map(Voice::new);
                self.moved();
            }
            // the index may have moved
            return self.changed();
        }
        self.moved();
        match successor {
            Some(uid) if self.state == PlayState::Playing => {
                // the entries are gone either way; a failure is an event
                let _ = self.play_entry(uid, TrackReason::Other);
            }
            uid => {
                self.cur = uid.map(Voice::new);
                self.set_state(PlayState::Stopped);
                self.track_changed(TrackReason::Other);
            }
        }
    }

    /// Empties the queue.
    pub(super) fn clear(&mut self) {
        let had = !self.queue.is_empty();
        self.leave();
        self.cur = None;
        self.set_state(PlayState::Stopped);
        self.queue.clear();
        self.shared.let_go();
        if had {
            self.queue_changed();
            self.track_changed(TrackReason::Other);
        }
    }

    pub(super) fn check(&self, revision: Option<u64>, indexes: &[u32]) -> Result<(), ErrorBody> {
        if revision.is_some_and(|revision| revision != self.queue.revision()) {
            return Err(busy("The queue changed"));
        }
        let len = self.queue.entries().len();
        match indexes.iter().find(|index| **index as usize >= len) {
            Some(index) => Err(ErrorBody::new(
                ErrorCode::BadArgs,
                format!("No queue entry at index {index}"),
            )),
            None => Ok(()),
        }
    }
}

/// Where these entries are; those that left are skipped.
fn indexes(queue: &Queue, these: &[u64]) -> Vec<u32> {
    let at = these.iter().filter_map(|uid| queue.position(*uid));
    at.map(|at| at as u32).collect()
}
