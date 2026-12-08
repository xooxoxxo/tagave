//! What clients ask the player for.

use tagave_api::{PlayEventKind, QueueTrack};
use tagave_proto::{
    ErrorBody, ErrorCode, OutputView, OutputsData, PlayState, QueueData, QueueJumpArgs,
    QueueMoveArgs, QueueRemoveArgs, SeekTo, TrackReason, VolTo,
};

use super::decks::Voice;
use super::{Added, Answer, Ask, Player};
use crate::config::Config;
use crate::dispatch::data;
use crate::queue::view;

/// Later than this, `previous` goes back to the start of the track.
const RESTART_MS: u64 = 3000;

impl Player {
    pub(super) fn ask(&mut self, ask: Ask) -> Answer {
        match ask {
            Ask::Status => return data(&self.status()),
            Ask::Resume => self.resume()?,
            Ask::Toggle(_) if self.state != PlayState::Playing => self.resume()?,
            Ask::Pause(turn) | Ask::Toggle(turn) => {
                self.quiet = self.quiet.max(turn);
                self.pause()?;
            }
            Ask::Next => {
                let next = self.cur.as_ref().and_then(|cur| self.queue.next(cur.uid));
                let next = next.ok_or_else(|| not_found("No next track"))?;
                self.play_entry(next, TrackReason::Next)?;
            }
            Ask::Previous => self.previous()?,
            Ask::Seek(to) => self.seek(to)?,
            Ask::Volume(to) => {
                self.volume = match to {
                    VolTo::Abs(volume) => volume.min(100),
                    VolTo::Rel(by) => (i16::from(self.volume) + i16::from(by)).clamp(0, 100) as u8,
                };
                self.send_volume();
                self.changed();
            }
            Ask::Stop(turn) => {
                self.turn = self.turn.max(turn);
                self.quiet = self.quiet.max(turn);
                self.stop();
            }
            Ask::Clear(turn) => {
                self.turn = self.turn.max(turn);
                self.emptied = self.emptied.max(turn);
                self.clear();
            }
            Ask::Queue => {
                let items = self.queue.entries().iter();
                return data(&QueueData {
                    revision: self.queue.revision(),
                    index: self.index(),
                    items: items.map(|entry| view(&entry.track)).collect(),
                });
            }
            Ask::Remove(args) => self.remove(&args)?,
            Ask::Move(args) => self.move_entry(args)?,
            Ask::Jump(args) => self.jump(args)?,
            Ask::Outputs => {
                let names = self.parts.audio.names().into_iter();
                let live = self.live.as_ref();
                return data(&OutputsData {
                    outputs: names.map(|name| OutputView { name }).collect(),
                    active: live.and_then(|live| live.device.clone()),
                    missing: live.and(self.missing_output.clone()),
                });
            }
            Ask::ConfigChanged(key, before) => self.config_changed(&key, &before),
            // these come as `Msg::Add`
            Ask::Play { .. } | Ask::Add { .. } => {}
        }
        Ok(None)
    }

    pub(super) fn add(&mut self, ask: Ask) -> Result<Added, ErrorBody> {
        let (session, found, turn, newest) = match &ask {
            Ask::Play {
                session,
                found,
                turn,
            } => (session, found, *turn, self.turn),
            Ask::Add {
                session,
                found,
                turn,
                ..
            } => (session, found, *turn, self.emptied),
            _ => return Err(not_found("Nothing to add")),
        };
        if !self.parts.accounts.is_current(session) {
            return Err(ErrorBody::new(ErrorCode::NotSignedIn, "Not signed in"));
        }
        if turn < newest {
            return Err(busy("Something else was played or stopped since"));
        }
        if !found.tracks.iter().any(|track| track.track.available) {
            return Err(not_found(why_not(&found.tracks)));
        }
        let of = found.tracks.len();
        let quiet = turn < self.quiet;
        match ask {
            Ask::Play {
                turn,
                session,
                found,
            } => {
                self.turn = turn;
                self.emptied = turn;
                self.leave();
                self.cur = None;
                self.session = Some(session);
                self.failures = 0;
                self.queue.replace(found.tracks);
                self.start_queue(quiet)?;
            }
            Ask::Add {
                session,
                found,
                next,
                ..
            } => {
                if self.queue.room() == 0 {
                    return Err(busy("The queue is full"));
                }
                let tracks = of.min(self.queue.room());
                let started = !self.queue.is_empty();
                if !started && !quiet {
                    // it will play: without a sound device nothing is added
                    self.ensure_output()?;
                }
                let cur = self
                    .cur
                    .as_ref()
                    .and_then(|cur| self.queue.position(cur.uid));
                let end = self.queue.entries().len();
                let at = if next {
                    cur.map_or(end, |cur| cur + 1)
                } else {
                    end
                };
                let first = self.queue.insert(at, found.tracks);
                self.session = Some(session);
                if !started {
                    self.start_queue(quiet)?;
                } else {
                    if self.cur.is_none() {
                        // played to its end: `play` goes on with the new ones
                        self.cur = first.map(Voice::new);
                    }
                    self.queue_changed();
                }
                return Ok(Added {
                    tracks: tracks as u32,
                    of: of as u32,
                });
            }
            _ => {}
        }
        Ok(Added {
            tracks: self.queue.entries().len() as u32,
            of: of as u32,
        })
    }

    /// Plays a queue that was just filled. `quiet`: someone paused since it
    /// was asked for, so it waits for the next `play`.
    fn start_queue(&mut self, quiet: bool) -> Result<(), ErrorBody> {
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

    fn resume(&mut self) -> Result<(), ErrorBody> {
        if self.state == PlayState::Playing {
            return Ok(());
        }
        self.failures = 0;
        self.quiet = 0;
        let Some(cur) = &self.cur else {
            let first = self.queue.playable_from(0);
            let first = first.ok_or_else(|| not_found("Nothing to play"))?;
            return self.play_entry(first, TrackReason::Play);
        };
        self.queue.set_broken(cur.uid, false);
        self.ensure_output()?;
        self.set_state(PlayState::Playing);
        self.sound();
        self.changed();
        Ok(())
    }

    fn pause(&mut self) -> Result<(), ErrorBody> {
        if self.cur.is_none() || self.state == PlayState::Stopped {
            return Err(not_found("Nothing is playing"));
        }
        if self.state == PlayState::Playing {
            self.set_state(PlayState::Paused);
            self.hush();
            self.changed();
        }
        Ok(())
    }

    fn previous(&mut self) -> Result<(), ErrorBody> {
        let cur = self.cur.as_ref();
        let cur = cur.ok_or_else(|| not_found("Nothing is playing"))?;
        let before = self.queue.previous(cur.uid);
        match before.filter(|_| cur.position_ms() <= RESTART_MS) {
            Some(before) => self.play_entry(before, TrackReason::Previous)?,
            None => {
                if self.state != PlayState::Stopped {
                    self.seek_to(0);
                }
                self.resume()?;
                self.changed();
            }
        }
        Ok(())
    }

    fn seek(&mut self, to: SeekTo) -> Result<(), ErrorBody> {
        let cur = self.cur.as_ref();
        let cur = cur.filter(|_| self.state != PlayState::Stopped);
        let cur = cur.ok_or_else(|| not_found("Nothing is playing"))?;
        let ms = match to {
            SeekTo::Abs(ms) => ms,
            SeekTo::Rel(by) => cur.position_ms().saturating_add_signed(by),
        };
        self.seek_to(ms);
        self.changed();
        Ok(())
    }

    /// Stops and goes back to the start of the track; the queue stays.
    fn stop(&mut self) {
        if self.state == PlayState::Stopped {
            return;
        }
        self.leave();
        self.set_state(PlayState::Stopped);
        self.changed();
    }

    /// Empties the queue.
    pub(super) fn clear(&mut self) {
        let had = !self.queue.is_empty();
        self.leave();
        self.cur = None;
        self.set_state(PlayState::Stopped);
        self.queue.clear();
        if had {
            self.queue_changed();
            self.track_changed(TrackReason::Other);
        }
    }

    pub(super) fn signed_out(&mut self) {
        // another person may have signed in and started already
        if let Some(session) = &self.session
            && !self.parts.accounts.is_current(session)
        {
            self.clear();
            self.session = None;
        }
    }

    fn check(&self, revision: Option<u64>, indexes: &[u32]) -> Result<(), ErrorBody> {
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

    fn remove(&mut self, args: &QueueRemoveArgs) -> Result<(), ErrorBody> {
        self.check(args.revision, &args.indexes)?;
        let index = self.index();
        let gone = u32::try_from(index).is_ok_and(|index| args.indexes.contains(&index));
        if gone {
            self.leave();
            self.cur = None;
        }
        self.queue.remove(&args.indexes);
        self.queue_changed();
        if gone {
            // what came after it takes its place
            let before = args.indexes.iter().filter(|i| (**i as i32) < index);
            let mut before: Vec<_> = before.collect();
            before.sort_unstable();
            before.dedup();
            match self.queue.playable_from(index as usize - before.len()) {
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
        } else {
            // the index may have moved
            self.changed();
        }
        Ok(())
    }

    fn move_entry(&mut self, args: QueueMoveArgs) -> Result<(), ErrorBody> {
        self.check(args.revision, &[args.from, args.to])?;
        if args.from != args.to {
            self.queue.move_entry(args.from as usize, args.to as usize);
            self.queue_changed();
            self.changed();
        }
        Ok(())
    }

    fn jump(&mut self, args: QueueJumpArgs) -> Result<(), ErrorBody> {
        self.check(args.revision, &[args.index])?;
        let entry = &self.queue.entries()[args.index as usize];
        if !entry.track.track.available {
            return Err(not_found(why_not(std::slice::from_ref(&entry.track))));
        }
        let uid = entry.uid;
        self.queue.set_broken(uid, false);
        self.failures = 0;
        self.play_entry(uid, TrackReason::Jump)
    }

    /// Plays an entry from its start, in place of the current one. Without a
    /// sound device it becomes the current one, paused.
    pub(super) fn play_entry(&mut self, uid: u64, reason: TrackReason) -> Result<(), ErrorBody> {
        self.call_back_handover();
        let ready = self.next.take_if(|next| next.uid == uid);
        self.leave();
        self.cur = Some(ready.unwrap_or_else(|| Voice::new(uid)));
        self.set_state(PlayState::Playing);
        if let Err(err) = self.ensure_output() {
            self.halt(err.clone());
            self.track_changed(reason);
            return Err(err);
        }
        self.sound();
        self.track_changed(reason);
        Ok(())
    }

    /// Silences the current track and the one prepared. One that was heard
    /// and not finished counts as skipped.
    pub(super) fn leave(&mut self) {
        self.drop_next();
        self.end_fade();
        if self.cur.as_ref().is_some_and(|cur| cur.reported) {
            self.report(PlayEventKind::Skipped);
        }
        if let Some(cur) = self.cur.take() {
            self.cur = Some(Voice::new(cur.uid));
            self.silence(cur);
        }
    }

    /// The file may have been edited by hand too, so any setting can differ.
    fn config_changed(&mut self, key: &str, before: &Config) {
        let (output, crossfade, name) = {
            let now = self.parts.config.read();
            (
                key == "output" || now.output != before.output,
                now.crossfade_s != before.crossfade_s,
                now.name != before.name,
            )
        };
        if output && self.live.is_some() {
            self.close_output();
            if self.state == PlayState::Playing {
                match self.ensure_output() {
                    Ok(()) => self.sound(),
                    Err(err) => self.halt(err),
                }
            }
        }
        if crossfade {
            // planned again with the new length
            self.call_back_handover();
        }
        if name {
            self.changed();
        }
    }
}

fn why_not(tracks: &[QueueTrack]) -> String {
    use tagave_api::UnplayableReason::*;
    let reason = tracks.iter().find_map(|track| track.track.reason.as_ref());
    match reason {
        Some(NotScanned) => "Not on the player yet".into(),
        Some(NoFile) => "The file is missing".into(),
        Some(Cue) => "A track inside a CUE image cannot be played".into(),
        Some(Offline) => "The music folder is offline".into(),
        Some(Other(_)) => "Not available".into(),
        None => "No tracks".into(),
    }
}

fn not_found(message: impl Into<String>) -> ErrorBody {
    ErrorBody::new(ErrorCode::NotFound, message)
}

fn busy(message: &str) -> ErrorBody {
    ErrorBody::new(ErrorCode::Busy, message)
}
