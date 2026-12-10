//! The person's queue, which their devices share: which of them plays it, what
//! the server still has to be told, and what it tells.
//!
//! The network side is `device` (events, heartbeats) and `sync` (reads and
//! writes, one at a time). It asks what to do next ([`Wants`]) and brings the
//! results back ([`News`]), so nothing here waits.
//!
//! **Server revisions** count the writes to the queue and start again at 1
//! after a clear. They stay in this file; clients see the queue's own count.

use std::sync::Arc;
use std::time::Duration;

use tagave_api::{
    ActiveDevice, CommandAction, DEVICE_NAME_MAX, DeviceKind, DeviceState, DeviceView,
    DevicesEvent, PlayerEvent, QueueChange, QueueEvent, QueueState, QueueWrite, TrackSummary,
    WriteMode,
};
use tagave_proto::{DeviceRef, ErrorBody, PlayState, Status, TrackReason, TrackView};

use super::Player;
use super::claim::{Claim, Known, ids};
use super::decks::Voice;
use super::edits::Change;
use crate::queue::{Queue, view};
use crate::report::MAX_MS;
use crate::session::Session;

/// How often the place is saved while music plays.
const SAVE_EVERY: Duration = Duration::from_secs(10);
/// How long a device that was sent the music may take to write the queue.
const SENT: Duration = Duration::from_secs(10);
/// A read that no revision settles.
pub(super) const ANY: u64 = u64::MAX;

/// What the server should be asked next, most urgent first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Wants {
    /// Say that this device plays now.
    Claim(u64),
    /// Read the queue, to see whether this claim still stands.
    Check(u64),
    /// Read the queue for this handoff.
    TakeOver(u64),
    /// Read the queue. The number changes when a read under way is too old.
    Read(u64),
    /// Save the place, in a moment.
    Save,
    Nothing,
}

/// What came from the server.
pub(crate) enum News {
    Event(PlayerEvent),
    /// For [`Wants::Read`].
    Read(u64, Box<QueueState>),
    /// For [`Wants::TakeOver`].
    TakeOver(u64, Result<Box<QueueState>, ErrorBody>),
    /// For [`Wants::Check`].
    Checked(u64, Box<QueueState>),
    /// The same, when it could not be read.
    Unchecked(u64),
    /// The answer to [`Player::claim_write`]: the revision written.
    Claimed(u64, Result<u64, NotDone>),
    /// The answer to [`Player::save_write`].
    Saved(u64, Result<u64, NotDone>),
    /// A write was refused: the queue changed.
    Stale,
    /// An edit was written, as this revision.
    Edited(Change, u64),
    /// The connection was given up.
    GivenUp,
}

pub(crate) enum NotDone {
    /// It is tried again.
    Later,
    No,
}

/// Where the music is.
pub(crate) struct Place {
    /// The other device that plays, with what it does now.
    pub remote: Option<DeviceView>,
    /// This device plays the queue, or could go on with it.
    pub holds: bool,
    pub playing: bool,
    /// The queue's entry, and the place in it.
    pub at: Option<(u32, u64)>,
    /// See [`Shared::presses`].
    pub presses: u64,
    /// Whose queue it is.
    pub owner: Option<String>,
    /// Another queue is on its way to this device.
    pub handed: bool,
    /// The server has a newer queue than the copy here.
    pub unread: bool,
}

pub(super) struct Handoff {
    pub n: u64,
    pub index: u32,
    pub position_ms: u64,
    /// The server's own handoff: the revision it wrote.
    pub revision: Option<u64>,
}

#[derive(Default)]
pub(super) struct Shared {
    /// This device plays the queue, as far as it knows. Playing implies it.
    pub holds: bool,
    /// A play here that the server has not confirmed.
    pub claim: Option<Claim>,
    pub claims: u64,
    /// The server's revision of the copy here, 0 for none.
    pub revision: u64,
    /// That revision's device and tracks.
    pub known: Option<Known>,
    /// The revision of the last play here.
    pub played: u64,
    /// Another device's play that was heard of since the claim.
    pub meanwhile: Option<u64>,
    /// The copy here is older than this revision.
    pub read: Option<u64>,
    pub reads: u64,
    /// Counts the places worth saving, and the last one saved.
    pub moved: u64,
    pub saved: u64,
    pub moved_at: Duration,
    /// The newest handoff, while its queue is read.
    pub handoff: Option<Handoff>,
    pub handoffs: u64,
    /// Commands that came after it. They are for its queue.
    pub waiting: Vec<CommandAction>,
    /// Plays pressed on this machine.
    pub presses: u64,
    pub devices: Vec<DeviceView>,
    pub active: Option<ActiveDevice>,
    /// `active` has the music that was sent to it. Until this time only a
    /// newer play changes that: the server may not have its queue write yet.
    sent_until: Option<Duration>,
    /// The other device's track that the queue was read for, and the revision
    /// it was missing from: reading that again does not help.
    missing: Option<(String, u64)>,
    /// When `devices` came, on the clock.
    pub heard: Duration,
    /// The track, index and device shown last, while another one plays.
    pub shown: Option<(Option<String>, i32, String)>,
}

impl Shared {
    pub fn read_after(&mut self, revision: u64) {
        self.read = Some(self.read.map_or(revision, |read| read.max(revision)));
        self.reads += 1;
    }

    /// The copy here is at `revision` now.
    pub fn reached(&mut self, revision: u64) {
        self.revision = revision;
        self.read = self.read.filter(|read| *read > revision);
    }

    /// No queue, or it is another device's: nothing here is for the server.
    pub fn let_go(&mut self) {
        self.holds = false;
        self.claim = None;
        self.meanwhile = None;
        self.handoff = None;
        self.waiting.clear();
    }

    fn owner(&self) -> Option<String> {
        let active = self.active.as_ref();
        active.map(|active| active.device_id.clone())
    }

    pub fn is_handed(&self) -> bool {
        self.handoff.is_some()
    }

    /// Someone paused here while a queue is handed over: it stays quiet.
    pub fn hold_back(&mut self) {
        self.waiting.push(CommandAction::Pause);
    }
}

impl Player {
    pub(super) fn me(&self) -> String {
        self.parts.config.read().device_id.clone()
    }

    /// The other device that plays, while it is online.
    pub(super) fn remote(&self) -> Option<&DeviceView> {
        let s = &self.shared;
        let active = s.active.as_ref().filter(|_| !s.holds)?;
        let device = s
            .devices
            .iter()
            .find(|d| d.state.device_id == active.device_id)?;
        (device.online && active.device_id != self.me()).then_some(device)
    }

    /// How far a device is now, from its last state.
    pub(super) fn place_of(&self, device: &DeviceView) -> u64 {
        let since = self.parts.clock.now().saturating_sub(self.shared.heard);
        let since = device.age_ms.saturating_add(since.as_millis() as u64);
        let ms = device
            .state
            .position_ms
            .saturating_add(if device.state.playing { since } else { 0 });
        let track = device.state.track.as_ref();
        ms.min(track.and_then(|t| t.duration_ms).unwrap_or(MAX_MS))
    }

    /// What the other device that plays is doing.
    pub(super) fn remote_status(&self) -> Option<Status> {
        let device = self.remote()?;
        let state = &device.state;
        Some(Status {
            state: match &state.track {
                _ if state.playing => PlayState::Playing,
                Some(_) => PlayState::Paused,
                None => PlayState::Stopped,
            },
            position_ms: self.place_of(device),
            volume: state.volume,
            track: state.track.as_ref().map(|track| self.remote_track(track)),
            index: match &state.track {
                Some(track) if self.is_current(track) => self.index(),
                _ => -1,
            },
            device: DeviceRef {
                id: state.device_id.clone(),
                name: state.name.clone(),
            },
            here: false,
            waiting: None,
        })
    }

    fn is_current(&self, track: &TrackSummary) -> bool {
        let entry = self.cur.as_ref().and_then(|cur| self.queue.get(cur.uid));
        entry.is_some_and(|entry| entry.track.track.local_track_id == track.local_track_id)
    }

    fn remote_track(&self, track: &TrackSummary) -> TrackView {
        let entry = self.cur.as_ref().and_then(|cur| self.queue.get(cur.uid));
        match entry.filter(|_| self.is_current(track)) {
            Some(entry) => view(&entry.track),
            _ => TrackView {
                id: track.local_track_id.clone(),
                title: track.title.clone(),
                artist: track.artist.clone(),
                album: track.album.clone(),
                year: None,
                track_no: None,
                duration_ms: track.duration_ms,
                cover_url: track.cover_url.clone(),
            },
        }
    }

    pub(super) fn whereabouts(&self) -> Place {
        let remote = self.remote().cloned().map(|mut device| {
            device.state.position_ms = self.place_of(&device);
            device
        });
        let position = match &remote {
            Some(device) => device.state.position_ms,
            None => self.cur.as_ref().map_or(0, Voice::position_ms),
        };
        Place {
            remote,
            holds: self.shared.holds,
            playing: self.state == PlayState::Playing,
            at: u32::try_from(self.index())
                .ok()
                .map(|index| (index, position)),
            presses: self.shared.presses,
            owner: self.shared.owner(),
            handed: self.shared.is_handed(),
            unread: self.shared.read.is_some(),
        }
    }

    /// This device's heartbeat.
    pub(super) fn device_state(&self) -> DeviceState {
        let device = self.parts.config.device();
        let uid = self.cur.as_ref().filter(|_| self.shared.holds);
        let entry = uid.and_then(|cur| self.queue.get(cur.uid));
        DeviceState {
            device_id: device.id,
            name: clip(&device.name, DEVICE_NAME_MAX),
            track: entry.map(|entry| {
                let t = &entry.track.track;
                let fits = |text: &String, max| text.encode_utf16().count() <= max;
                TrackSummary {
                    local_track_id: t.local_track_id.clone(),
                    title: clip(&t.title, 500),
                    artist: clip(&t.artist, 500),
                    album: clip(&t.album, 500),
                    album_id: Some(entry.track.album_id.clone()).filter(|id| fits(id, 64)),
                    cover_url: entry.track.cover_url.clone().filter(|url| fits(url, 500)),
                    duration_ms: t.duration_ms,
                }
            }),
            index: entry.map_or(-1, |_| self.index()),
            position_ms: match (entry, &self.cur) {
                (Some(_), Some(cur)) => cur.position_ms().min(MAX_MS),
                _ => 0,
            },
            playing: self.shared.holds && self.state == PlayState::Playing,
            blocked: false,
            volume: self.volume,
            hidden: false,
            casting: None,
            kind: DeviceKind::Terminal,
        }
    }

    pub(super) fn wants(&self) -> Wants {
        let s = &self.shared;
        match (&s.claim, &s.handoff, s.read) {
            (Some(claim), ..) => claim.wants(),
            (_, Some(handoff), _) => Wants::TakeOver(handoff.n),
            (.., Some(_)) => Wants::Read(s.reads),
            _ if s.holds && s.moved != s.saved && !self.queue.is_empty() => Wants::Save,
            _ => Wants::Nothing,
        }
    }

    /// The queue as it would be written.
    pub(super) fn write(&self, queue: &Queue, index: i32, mode: WriteMode) -> QueueWrite {
        let position = self.cur.as_ref().map_or(0, Voice::position_ms);
        QueueWrite {
            items: queue.items(),
            context: queue.context.clone(),
            index,
            position_ms: position.min(MAX_MS),
            device_id: self.me(),
            mode,
            revision: (mode != WriteMode::Play).then_some(self.shared.revision),
        }
    }

    /// `None` when there is nothing of this device's to save.
    pub(super) fn save_write(&self) -> Option<(u64, QueueWrite)> {
        let s = &self.shared;
        let mine = s.holds && s.claim.is_none() && s.read.is_none() && !self.queue.is_empty();
        let write = || self.write(&self.queue, self.index(), WriteMode::Save);
        mine.then(|| (s.moved, write()))
    }

    /// The place is worth saving.
    pub(super) fn moved(&mut self) {
        self.shared.moved += 1;
        self.shared.moved_at = self.parts.clock.now();
        self.parts.wakes.sync.notify_one();
    }

    pub(super) fn save_now_and_then(&mut self) {
        if self.state == PlayState::Playing
            && self.parts.clock.now().saturating_sub(self.shared.moved_at) >= SAVE_EVERY
        {
            self.moved();
        }
    }

    /// Someone pressed play on this machine: that ends a handoff being read.
    pub(super) fn pressed(&mut self) {
        self.shared.presses += 1;
        self.shared.handoff = None;
        self.shared.waiting.clear();
        self.parts.wakes.sync.notify_one();
    }

    /// Another device plays now: this one goes quiet, its place kept.
    pub(super) fn lose(&mut self) {
        let place = self.cur.as_ref().map(Voice::position_ms);
        self.leave();
        if let (Some(cur), Some(place)) = (&mut self.cur, place) {
            cur.start_ms = place;
        }
        self.shared.let_go();
        self.rest();
        self.parts.wakes.beat.notify_one();
    }

    pub(super) fn rest(&mut self) {
        self.set_state(match self.cur {
            Some(_) => PlayState::Paused,
            None => PlayState::Stopped,
        });
    }

    /// `to`, the target of `devices.send`, has the music. `presses` and
    /// `owner` are from the [`Place`] before that.
    pub(super) fn moved_to(&mut self, to: String, presses: u64, owner: Option<String>) {
        if self.shared.presses != presses || self.shared.claim.is_some() {
            return;
        }
        let held = self.shared.holds;
        if held {
            self.lose();
        }
        let s = &mut self.shared;
        // unless it was written already, or another device played since
        if s.owner() == owner && owner.as_ref() != Some(&to) {
            s.active = Some(ActiveDevice {
                device_id: to,
                revision: s.active.as_ref().map_or(s.revision, |a| a.revision),
            });
            s.sent_until = Some(self.parts.clock.now() + SENT);
            self.follow_place(false);
        }
        if self.remote().is_some() {
            self.show(TrackReason::Transfer);
        } else if held {
            self.changed();
        }
    }

    /// No one is signed in, or another person.
    pub(super) fn forget_devices(&mut self) {
        let s = std::mem::take(&mut self.shared);
        self.shared = Shared {
            claims: s.claims,
            reads: s.reads,
            handoffs: s.handoffs,
            presses: s.presses,
            ..Shared::default()
        };
    }

    pub(super) fn news(&mut self, session: Arc<Session>, news: News) {
        if !self.parts.accounts.is_current(&session) {
            return;
        }
        self.session = Some(session);
        match news {
            News::Event(PlayerEvent::Hello) | News::Stale => self.shared.read_after(ANY),
            News::Event(PlayerEvent::Devices(event)) => self.devices(event),
            News::Event(PlayerEvent::Queue(event)) => self.queue_event(event),
            News::Event(PlayerEvent::Command(event)) => self.command_event(event),
            News::Read(n, queue) => {
                if self.wants() == Wants::Read(n) {
                    self.shared.read = None;
                    self.adopt(*queue);
                }
            }
            News::TakeOver(n, queue) => self.take_over(n, queue),
            News::Checked(n, queue) => self.checked(n, *queue),
            News::Unchecked(n) => self.unchecked(n),
            News::GivenUp => {
                // music must not start long after it was sent here
                self.shared.handoff = None;
                self.shared.waiting.clear();
            }
            News::Claimed(claim, answer) => self.claimed(claim, answer),
            News::Saved(moved, answer) => match answer {
                Ok(revision) => {
                    // cleared or taken meanwhile: that came later
                    if self.shared.holds && self.shared.revision > 0 {
                        self.shared.reached(revision);
                        self.note_known(self.me());
                        if let Some(claim) = &mut self.shared.claim {
                            claim.saved(revision);
                        }
                    }
                    self.shared.saved = moved;
                }
                Err(NotDone::Later) => {}
                Err(NotDone::No) => self.shared.saved = moved,
            },
            News::Edited(change, revision) => {
                // also before a claim that waits: it would undo the edit
                if self.queue.changes() == change.over {
                    self.shared.reached(revision);
                    // a clear starts the revisions again
                    self.shared.played = self.shared.played.min(revision);
                    self.edited(change.queue);
                    let device = self.shared.known.take().map(|known| known.device);
                    self.note_known(device.unwrap_or_else(|| self.me()));
                }
            }
        }
        self.parts.wakes.sync.notify_one();
    }

    fn devices(&mut self, event: DevicesEvent) {
        let now = self.parts.clock.now();
        let s = &mut self.shared;
        s.devices = event.devices;
        s.sent_until = s.sent_until.filter(|until| now < *until);
        if s.sent_until.is_none() {
            s.active = event.active;
        }
        s.heard = now;
        self.follow_place(true);
        self.show(TrackReason::Other);
    }

    /// While another device has the queue, the place here is that device's. If
    /// it goes away, this is where `play` goes on. `fresh`: its state is new, so
    /// a track missing here is worth a read.
    pub(super) fn follow_place(&mut self, fresh: bool) {
        let s = &self.shared;
        let Some(active) = s.active.as_ref().filter(|_| !s.holds) else {
            return;
        };
        let me = self.me();
        let mut devices = s.devices.iter();
        let device =
            devices.find(|d| d.state.device_id == active.device_id && active.device_id != me);
        let Some((device, track)) = device.and_then(|d| Some((d, d.state.track.as_ref()?))) else {
            return;
        };
        let place = self.place_of(device);
        let index = usize::try_from(device.state.index).unwrap_or(0);
        match self.queue.nearest(index, &track.local_track_id) {
            Some(uid) => {
                self.cur = Some(Voice {
                    start_ms: place,
                    ..Voice::new(uid)
                });
                self.rest();
            }
            None if fresh && device.online => {
                let missing = Some((track.local_track_id.clone(), self.shared.revision));
                if self.shared.missing != missing {
                    self.shared.missing = missing;
                    self.shared.read_after(ANY);
                }
            }
            None => {}
        }
    }

    /// Tells the subscribers what another device does.
    pub(super) fn show(&mut self, reason: TrackReason) {
        let Some(status) = self.remote_status() else {
            if self.shared.shown.take().is_some() {
                self.tell_track(reason);
            }
            return;
        };
        let track = status.track.as_ref().map(|track| track.id.clone());
        let now = (track, status.index, status.device.id);
        if self.shared.shown.as_ref() == Some(&now) {
            self.tell_state();
        } else {
            let other = |shown: &(_, _, String)| shown.2 != now.2;
            let moved = self.shared.shown.as_ref().is_none_or(other);
            self.shared.shown = Some(now);
            self.tell_track(if moved { TrackReason::Transfer } else { reason });
        }
    }

    fn queue_event(&mut self, event: QueueEvent) {
        let s = &mut self.shared;
        let Some(device_id) = event.device_id.filter(|_| event.mode != QueueChange::Clear) else {
            // This can be older than a play here. The read tells, and nothing
            // is saved before it: a save would bring the old queue back.
            s.revision = 0;
            s.played = 0;
            s.active = None;
            s.sent_until = None;
            s.known = None;
            s.claim_cleared();
            s.read_after(ANY);
            return;
        };
        let revision = event.revision;
        let mine = device_id == self.parts.config.read().device_id;
        if event.mode == QueueChange::Play {
            s.sent_until = None;
        }
        if s.sent_until.is_none() && s.active.as_ref().is_none_or(|a| a.revision <= revision) {
            s.active = Some(ActiveDevice {
                device_id,
                revision,
            });
        }
        if let Some(claim) = &mut s.claim {
            if event.mode != QueueChange::Play {
                claim.note(revision);
            }
            match event.mode {
                QueueChange::Play if mine => {
                    s.meanwhile = s.meanwhile.filter(|other| *other > revision);
                }
                QueueChange::Play => s.claim_heard(revision),
                // once the claim is through, unless that is the newer write
                QueueChange::Edit if mine => s.read_after(revision),
                _ => {}
            }
            return;
        }
        if revision <= s.revision {
            return;
        }
        if !mine {
            // also one that was asked for before that device played
            let taken = event.mode == QueueChange::Play;
            if s.holds || (taken && s.handoff.is_some()) {
                self.lose();
                self.follow_place(false);
                self.show(TrackReason::Transfer);
            }
            self.shared.read_after(revision);
        } else if event.mode == QueueChange::Edit || !s.holds {
            // this device's own writes need no read
            s.read_after(revision);
        }
    }

    /// Takes the server's queue as it is.
    pub(super) fn adopt(&mut self, queue: QueueState) {
        let mine = queue.device_id.as_deref() == Some(&self.me());
        let s = &mut self.shared;
        s.revision = queue.revision;
        // a clear starts the revisions again
        s.played = s.played.min(queue.revision);
        s.sent_until = None;
        s.active = queue.device_id.clone().map(|device_id| ActiveDevice {
            device_id,
            revision: queue.revision,
        });
        s.known = queue.device_id.clone().map(|device| Known {
            device,
            context: queue.context.clone(),
            ids: ids(&queue),
        });
        let index = usize::try_from(queue.index).ok();
        let playing = self.state == PlayState::Playing;
        if s.holds && mine {
            // another device changed it: what plays plays on
            let uid = self.cur.as_ref().map(|cur| cur.uid);
            let track = uid.and_then(|uid| self.queue.get(uid));
            let track = track.map(|entry| entry.track.track.local_track_id.clone());
            let items = queue.items.iter().enumerate();
            let near = items
                .filter(|(_, item)| Some(&item.track.track.local_track_id) == track.as_ref())
                .min_by_key(|(at, _)| at.abs_diff(index.unwrap_or(0)));
            let keep = near.and_then(|(at, _)| Some((at, uid?)));
            if keep.is_some() || (uid.is_none() && !queue.items.is_empty()) {
                let before = self.queue.changes();
                self.queue.sync(queue.items, queue.context, keep);
                if self.queue.changes() != before {
                    self.queue_changed();
                    self.changed();
                }
                return;
            }
            if playing {
                // without what plays here: the queue here stays, as on the web
                return self.moved();
            }
        }
        if self.shared.holds {
            self.lose();
        }
        if queue.items.is_empty() {
            self.clear();
            return self.show(TrackReason::Other);
        }
        let before = (self.queue.changes(), self.index());
        self.queue.sync(queue.items, queue.context, None);
        let entry = index.and_then(|index| self.queue.entries().get(index));
        self.cur = entry.map(|entry| Voice {
            start_ms: queue.position_ms,
            ..Voice::new(entry.uid)
        });
        self.shared.holds = mine;
        self.rest();
        self.follow_place(false);
        if mine {
            self.parts.wakes.beat.notify_one();
        }
        if self.queue.changes() != before.0 {
            self.new_queue_id();
            self.queue_changed();
        }
        if self.remote().is_some() || self.shared.shown.is_some() {
            self.show(TrackReason::Other);
        } else if playing || (self.queue.changes(), self.index()) != before {
            self.track_changed(TrackReason::Other);
        }
        // this is the place the server has
        self.shared.saved = self.shared.moved;
    }
}

/// At most `max` UTF-16 units, which is what the server counts.
fn clip(text: &str, max: usize) -> String {
    let mut units = 0;
    let fits = |c: &char| {
        units += c.len_utf16();
        units <= max
    };
    text.chars().take_while(fits).collect()
}
