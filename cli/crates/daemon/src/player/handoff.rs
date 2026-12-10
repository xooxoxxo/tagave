//! Commands from the person's other devices, and the queue moving between
//! them and this one.
//!
//! A transfer names a queue that has to be read first. Until it is here, the
//! keys that follow it wait: they are for that queue. A newer transfer, a play
//! pressed here or a play on another device ends the one being read.

use tagave_api::{CommandAction, CommandEvent, DeviceView, QueueState};
use tagave_proto::{ErrorBody, PlayState, QueueJumpArgs, SeekTo, TrackReason, VolTo};

use super::commands::not_found;
use super::shared::{ANY, Handoff};
use super::{Ask, Player};

impl Player {
    pub(super) fn command_event(&mut self, event: CommandEvent) {
        if event.to != self.me() {
            return;
        }
        let s = &mut self.shared;
        match event.action {
            CommandAction::Transfer { index, position_ms } => {
                s.handoffs += 1;
                s.handoff = Some(Handoff {
                    n: s.handoffs,
                    index,
                    position_ms,
                    revision: event.revision,
                });
                // they were for the queue that this one replaces
                s.waiting.clear();
                // this came later than those
                s.claim_handed();
            }
            // the volume is the device's, not the queue's
            CommandAction::Volume(_) if s.handoff.is_some() => self.command(event.action),
            action => {
                if s.handoff.is_some() {
                    s.waiting.push(action);
                    // Pause also stops what still plays here
                    if action != CommandAction::Pause {
                        return;
                    }
                }
                if self.shared.holds {
                    self.command(action);
                }
            }
        }
    }

    /// Runs another device's command. One that cannot be done is dropped.
    fn command(&mut self, action: CommandAction) {
        let ask = match action {
            CommandAction::Play => Ask::Resume,
            CommandAction::Pause => Ask::Pause(0),
            CommandAction::Next => Ask::Next,
            CommandAction::Previous => Ask::Previous,
            CommandAction::Seek { position_ms } => Ask::Seek(SeekTo::Abs(position_ms)),
            CommandAction::Volume(volume) => Ask::Volume(VolTo::Abs(volume)),
            CommandAction::Index(index) => Ask::Jump(QueueJumpArgs {
                index,
                revision: None,
            }),
            CommandAction::Transfer { .. } => return,
        };
        let _ = self.ask(ask);
    }

    pub(super) fn take_over(&mut self, n: u64, queue: Result<Box<QueueState>, ErrorBody>) {
        // a newer handoff, or a play here, came after it
        let Some(handoff) = self.shared.handoff.take_if(|handoff| handoff.n == n) else {
            return;
        };
        let waiting = std::mem::take(&mut self.shared.waiting);
        // what waited is for the queue handed over, and for no other
        if self.load_handoff(&handoff, queue) {
            for action in waiting {
                self.command(action);
            }
        }
    }

    /// False when nothing was handed over after all.
    fn load_handoff(
        &mut self,
        handoff: &Handoff,
        queue: Result<Box<QueueState>, ErrorBody>,
    ) -> bool {
        let queue = match queue {
            Ok(queue) => Some(*queue),
            // the copy here has to do; after the server's own handoff it is
            // another queue
            Err(_) if handoff.revision.is_none() && !self.queue.is_empty() => None,
            Err(why) => {
                self.parts.hub.error(why);
                self.shared.read_after(ANY);
                return false;
            }
        };
        if let (Some(queue), Some(revision)) = (&queue, handoff.revision) {
            let mine = queue.device_id.as_deref() == Some(&self.me());
            // revisions start again after a clear
            let played = self.shared.played.min(queue.revision);
            if !mine || played > revision {
                self.adopt(queue.clone());
                return false;
            }
        }
        if let Err(why) = self.ensure_output() {
            if self.state == PlayState::Playing {
                // a play here waited for the same output
                self.halt(why);
            } else {
                self.parts.hub.error(why);
            }
            self.shared.read_after(ANY);
            return false;
        }
        self.leave();
        self.cur = None;
        let before = self.queue.changes();
        let (mut index, mut place) = (handoff.index as usize, handoff.position_ms);
        if let Some(queue) = queue {
            if handoff.revision.is_some() {
                // tracks may have left the library since the command
                index = usize::try_from(queue.index).unwrap_or(0);
                place = queue.position_ms;
            }
            self.shared.reached(queue.revision);
            self.shared.read = None;
            self.queue.sync(queue.items, queue.context, None);
        }
        self.new_queue_id();
        if self.queue.changes() != before {
            self.queue_changed();
        }
        self.failures = 0;
        let index = index.min(self.queue.entries().len().saturating_sub(1));
        let Some(uid) = self.queue.playable_from(index) else {
            self.rest();
            self.track_changed(TrackReason::Transfer);
            self.parts.hub.error(not_found("Nothing to play"));
            return false;
        };
        if self.queue.position(uid) != Some(index) {
            place = 0;
        }
        match handoff.revision {
            // the server has it already
            Some(_) => {
                self.shared.holds = true;
                self.shared.shown = None;
                self.moved();
            }
            None => self.own(true),
        }
        self.play_from(uid, place, TrackReason::Transfer).is_ok()
    }

    /// Brings the music to this machine.
    pub(super) fn here(&mut self) -> Result<(), ErrorBody> {
        if self.shared.holds {
            return self.resume();
        }
        let place = self.whereabouts();
        let cur = self.cur.as_ref().map(|cur| (cur.uid, place.at));
        let Some((uid, Some((_, position)))) = cur else {
            return self.resume();
        };
        self.ensure_output()?;
        self.failures = 0;
        self.queue.set_broken(uid, false);
        self.play_from(uid, position, TrackReason::Transfer)
    }

    /// A command that another device took: shown at once, until its next
    /// state. Two steps in a row then add up.
    pub(super) fn sent(&mut self, device_id: &str, action: CommandAction) {
        let now = self.parts.clock.now();
        let place = self.remote().map(|device| self.place_of(device));
        let same = |d: &&mut DeviceView| d.state.device_id == device_id;
        let Some(device) = self.shared.devices.iter_mut().find(same) else {
            return;
        };
        // the others keep their age
        let since = now.saturating_sub(self.shared.heard).as_millis() as u64;
        if let Some(place) = place {
            device.state.position_ms = place;
            device.age_ms = 0;
        }
        match action {
            CommandAction::Play => device.state.playing = true,
            CommandAction::Pause => device.state.playing = false,
            CommandAction::Seek { position_ms } => device.state.position_ms = position_ms,
            CommandAction::Volume(volume) => device.state.volume = volume,
            _ => {}
        }
        let others = self.shared.devices.iter_mut();
        for other in others.filter(|d| d.state.device_id != device_id) {
            other.age_ms = other.age_ms.saturating_add(since);
        }
        self.shared.heard = now;
        self.show(TrackReason::Other);
    }
}
