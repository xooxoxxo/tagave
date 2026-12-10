//! What clients ask the player for.

use tagave_api::{PlayEventKind, QueueTrack};
use tagave_proto::{
    ErrorBody, ErrorCode, OutputView, OutputsData, PlayState, QueueData, QueueJumpArgs, SeekTo,
    TrackReason, VolTo,
};

use super::decks::Voice;
use super::{Answer, Ask, Player};
use crate::config::Config;
use crate::dispatch::data;
use crate::queue::view;

/// Later than this, `previous` goes back to the start of the track.
const RESTART_MS: u64 = 3000;

impl Player {
    /// Of a track in the queue, or of the one that another device plays.
    pub(super) fn cover_url(&self, track: &str) -> Result<Option<String>, ErrorBody> {
        let mut entries = self.queue.entries().iter();
        if let Some(entry) = entries.find(|entry| entry.track.track.local_track_id == track) {
            return Ok(entry.track.cover_url.clone());
        }
        let playing = self.status().track.filter(|playing| playing.id == track);
        let playing = playing.ok_or_else(|| not_found("Not in the queue"))?;
        Ok(playing.cover_url)
    }

    /// A command given on this machine.
    pub(super) fn ask_here(&mut self, ask: Ask) -> Answer {
        let playing = |player: &Self| {
            let cur = player.cur.as_ref().map(|cur| cur.uid);
            cur.filter(|_| player.state == PlayState::Playing)
        };
        let before = playing(self);
        let quiet = match ask {
            Ask::Pause(_) | Ask::Stop(_) => true,
            Ask::Toggle(_) => before.is_some(),
            _ => false,
        };
        // these start a track even when it is the one that plays
        let starts = matches!(ask, Ask::Jump(_) | Ask::Next | Ask::Previous);
        let answer = self.ask(ask);
        if quiet && self.shared.is_handed() {
            self.shared.hold_back();
            return Ok(None);
        }
        let now = playing(self);
        if answer.is_ok() && now.is_some() && (starts || now != before) {
            // another device may have played unnoticed while this one was
            // paused, and a handoff has changed the server's queue
            if before.is_none() || self.shared.is_handed() {
                self.own_again();
            }
            self.pressed();
        }
        answer
    }

    /// The same for a command from another device.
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
                self.parts.volume.send_replace(self.volume);
                self.send_volume();
                self.changed();
            }
            Ask::Stop(turn) => {
                self.turn = self.turn.max(turn);
                self.quiet = self.quiet.max(turn);
                self.stop();
            }
            Ask::Queue => {
                let items = self.queue.entries().iter();
                return data(&QueueData {
                    revision: self.queue.revision(),
                    index: self.index(),
                    items: items.map(|entry| view(&entry.track)).collect(),
                });
            }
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
            Ask::CheckJump(args) => {
                self.jump_target(args)?;
            }
            Ask::Here => self.here()?,
            Ask::Elsewhere(turn) => {
                if turn < self.turn {
                    return Err(busy("Something else was played or stopped since"));
                }
                self.turn = turn;
                self.emptied = turn;
            }
            Ask::HoldBack => {
                if self.shared.is_handed() {
                    self.shared.hold_back();
                }
            }
            Ask::MovedTo(to, presses, owner) => self.moved_to(to, presses, owner),
            Ask::Sent(device, action) => self.sent(&device, action),
        }
        Ok(None)
    }

    pub(super) fn resume(&mut self) -> Result<(), ErrorBody> {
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
        self.begin_output()?;
        self.own(false);
        self.set_state(PlayState::Playing);
        self.sound();
        self.changed();
        Ok(())
    }

    fn pause(&mut self) -> Result<(), ErrorBody> {
        if !self.has_music() {
            return Err(not_found("Nothing is playing"));
        }
        if self.state == PlayState::Playing {
            self.set_state(PlayState::Paused);
            self.hush();
            self.moved();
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
                self.moved();
                self.changed();
            }
        }
        Ok(())
    }

    fn seek(&mut self, to: SeekTo) -> Result<(), ErrorBody> {
        let cur = self.cur.as_ref().filter(|_| self.has_music());
        let cur = cur.ok_or_else(|| not_found("Nothing is playing"))?;
        let ms = match to {
            SeekTo::Abs(ms) => ms,
            SeekTo::Rel(by) => cur.position_ms().saturating_add_signed(by),
        };
        self.seek_to(ms);
        self.moved();
        self.changed();
        Ok(())
    }

    /// Plays, or is paused, on this device. A queue that rests here is none.
    fn has_music(&self) -> bool {
        self.shared.holds && self.cur.is_some() && self.state != PlayState::Stopped
    }

    /// Stops and goes back to the start of the track; the queue stays.
    fn stop(&mut self) {
        if self.state == PlayState::Stopped {
            return;
        }
        self.leave();
        self.set_state(PlayState::Stopped);
        self.moved();
        self.changed();
    }

    pub(super) fn signed_out(&mut self) {
        // another person may have signed in and started already
        if let Some(session) = &self.session
            && !self.parts.accounts.is_current(session)
        {
            self.forget_devices();
            self.clear();
            self.session = None;
        }
    }

    fn jump_target(&self, args: QueueJumpArgs) -> Result<u64, ErrorBody> {
        self.check(args.revision, &[args.index])?;
        let entry = &self.queue.entries()[args.index as usize];
        if !entry.track.track.available {
            return Err(not_found(why_not(std::slice::from_ref(&entry.track))));
        }
        Ok(entry.uid)
    }

    fn jump(&mut self, args: QueueJumpArgs) -> Result<(), ErrorBody> {
        let uid = self.jump_target(args)?;
        self.queue.set_broken(uid, false);
        self.failures = 0;
        self.play_entry(uid, TrackReason::Jump)
    }

    /// Plays an entry from its start, in place of the current one. Without a
    /// sound device it becomes the current one, paused.
    pub(super) fn play_entry(&mut self, uid: u64, reason: TrackReason) -> Result<(), ErrorBody> {
        self.play_from(uid, 0, reason)
    }

    pub(super) fn play_from(
        &mut self,
        uid: u64,
        start_ms: u64,
        reason: TrackReason,
    ) -> Result<(), ErrorBody> {
        self.call_back_handover();
        let ready = self.next.take_if(|next| next.uid == uid && start_ms == 0);
        self.leave();
        self.cur = Some(ready.unwrap_or_else(|| Voice {
            start_ms,
            ..Voice::new(uid)
        }));
        self.set_state(PlayState::Playing);
        if let Err(err) = self.begin_output() {
            self.halt(err.clone());
            self.track_changed(reason);
            return Err(err);
        }
        self.own(false);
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
        if output && (self.live.is_some() || self.opening.is_some()) {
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

pub(crate) fn why_not(tracks: &[QueueTrack]) -> String {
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

pub(super) fn not_found(message: impl Into<String>) -> ErrorBody {
    ErrorBody::new(ErrorCode::NotFound, message)
}

pub(super) fn busy(message: &str) -> ErrorBody {
    ErrorBody::new(ErrorCode::Busy, message)
}
