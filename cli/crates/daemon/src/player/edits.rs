//! Changes to the queue's entries. The queue is the person's, whichever device
//! plays it: a change is worked out here, written by `sync`, and made here
//! once the server has it. An error means that nothing was done.

use std::sync::Arc;

use tagave_api::{Origin, QueueContext, QueueTrack, QueueWrite, WriteMode};
use tagave_proto::{ErrorBody, ErrorCode, PlayState, QueueMoveArgs, QueueRemoveArgs, TrackReason};

use super::commands::{busy, not_found, why_not};
use super::decks::Voice;
use super::{Added, Player};
use crate::items::Found;
use crate::queue::Queue;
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
    /// With the command's turn.
    Clear(u64),
    /// What is left of a clear while another device plays: its track stays.
    ClearRest,
}

/// What an edit needs.
pub(crate) enum Plan {
    /// Nothing, or nothing more.
    Done(Option<Added>),
    Write(Edit, QueueWrite, u64, Option<Added>),
    /// No queue is left.
    Delete(Edit, u64),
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
        let of = self.check_tracks(&session, &found, turn, self.turn)?;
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

    /// Returns how many tracks there are.
    fn check_tracks(
        &self,
        session: &Arc<Session>,
        found: &Found,
        turn: u64,
        newest: u64,
    ) -> Result<u32, ErrorBody> {
        if !self.parts.accounts.is_current(session) {
            return Err(ErrorBody::new(ErrorCode::NotSignedIn, "Not signed in"));
        }
        if turn < newest {
            return Err(busy("Something else was played or stopped since"));
        }
        if !found.tracks.iter().any(|track| track.track.available) {
            return Err(not_found(why_not(&found.tracks)));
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
        let mut added = None;
        match &edit {
            Edit::Add {
                turn,
                session,
                found,
                ..
            } => {
                let of = self.check_tracks(session, found, *turn, self.emptied)?;
                if self.queue.is_empty() {
                    return self.add_first(*turn, session.clone(), &found.tracks, of);
                }
                if self.queue.room() == 0 {
                    return Err(busy("The queue is full"));
                }
                added = Some(Added {
                    tracks: of.min(self.queue.room() as u32),
                    of,
                });
            }
            Edit::Remove(args) => {
                self.check(args.revision, &args.indexes)?;
                // a browser keeps what it plays, and would bring it back
                let index = u32::try_from(self.index());
                if index.is_ok_and(|index| args.indexes.contains(&index))
                    && let Some(device) = self.remote()
                {
                    return Err(busy(&format!("{}: playing this track", device.state.name)));
                }
            }
            Edit::Move(args) => {
                self.check(args.revision, &[args.from, args.to])?;
                if args.from == args.to {
                    return Ok(Plan::Done(None));
                }
            }
            Edit::Clear(turn) => {
                self.turn = self.turn.max(*turn);
                self.emptied = self.emptied.max(*turn);
                if self.remote().is_some() && self.cur.is_some() {
                    return self.plan(Edit::ClearRest);
                }
                return Ok(Plan::Delete(edit, self.queue.changes()));
            }
            Edit::ClearRest => {
                if self.queue.entries().len() <= 1 {
                    return Ok(Plan::Done(None));
                }
            }
        }
        let mut queue = self.queue.clone();
        self.apply(&edit, &mut queue);
        if queue.is_empty() {
            return Ok(Plan::Delete(Edit::Clear(0), self.queue.changes()));
        }
        let cur = self.cur.as_ref().map(|cur| cur.uid);
        let index = match cur.and_then(|uid| queue.position(uid)) {
            Some(at) => Some(at),
            None => self.successor(&edit).and_then(|uid| queue.position(uid)),
        };
        let mode = match self.shared.holds {
            true => WriteMode::Save,
            false => WriteMode::Edit,
        };
        let write = self.write(&queue, index.map_or(-1, |at| at as i32), mode);
        Ok(Plan::Write(edit, write, self.queue.changes(), added))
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
            self.ensure_output()?;
        }
        self.session = Some(session);
        self.queue.insert(0, tracks.to_vec(), &Origin::Queued);
        self.start_queue(quiet)?;
        Ok(Plan::Done(Some(Added {
            tracks: self.queue.entries().len() as u32,
            of,
        })))
    }

    /// The entry that plays in place of the current one when an edit takes
    /// that out: the next one that stays.
    fn successor(&self, edit: &Edit) -> Option<u64> {
        let gone = |at: usize| match edit {
            Edit::Remove(args) => args.indexes.contains(&(at as u32)),
            _ => false,
        };
        let from = usize::try_from(self.index()).ok()?;
        let entries = self.queue.entries().iter().enumerate().skip(from);
        let mut rest = entries.filter(|(at, entry)| !gone(*at) && entry.playable());
        rest.next().map(|(_, entry)| entry.uid)
    }

    /// Changes the entries. Returns the first one added.
    fn apply(&self, edit: &Edit, queue: &mut Queue) -> Option<u64> {
        match edit {
            Edit::Add { found, next, .. } => {
                let cur = self.cur.as_ref().and_then(|cur| queue.position(cur.uid));
                let end = queue.entries().len();
                let at = cur.filter(|_| *next).map_or(end, |cur| cur + 1);
                return queue.insert(at, found.tracks.clone(), &Origin::Queued);
            }
            Edit::Remove(args) => queue.remove(&args.indexes),
            Edit::Move(args) => queue.move_entry(args.from as usize, args.to as usize),
            Edit::ClearRest => {
                let cur = self.cur.as_ref().and_then(|cur| queue.position(cur.uid));
                let others = 0..queue.entries().len() as u32;
                let others: Vec<u32> = others.filter(|at| Some(*at as usize) != cur).collect();
                queue.remove(&others);
            }
            Edit::Clear(_) => queue.clear(),
        }
        None
    }

    /// The server has this edit: the same here. Nothing changed since its plan.
    pub(super) fn edited(&mut self, edit: Edit) {
        if matches!(edit, Edit::Clear(_)) {
            return self.clear();
        }
        let gone = match &edit {
            Edit::Remove(args) => {
                u32::try_from(self.index()).is_ok_and(|index| args.indexes.contains(&index))
            }
            _ => false,
        };
        let successor = self.successor(&edit).filter(|_| gone);
        if gone {
            self.leave();
            self.cur = None;
        }
        let mut queue = std::mem::take(&mut self.queue);
        let first = self.apply(&edit, &mut queue);
        self.queue = queue;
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
