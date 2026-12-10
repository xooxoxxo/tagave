//! The person's other devices: finding one by name, steering the one that
//! plays, and moving the music.

use std::sync::Arc;
use std::time::Duration;

use tagave_api::{
    ApiError, CommandAction, DeviceView, Handoff, PlayerCommand, QueueChange, QueueContext,
    QueueEvent, QueueItem,
};
use tagave_proto::{
    Command, DeviceRef, DeviceView as DeviceRow, ErrorBody, ErrorCode, MAX_SEEK_MS, PlayData,
    Queued, SeekTo, VolTo,
};
use tokio::sync::oneshot;
use tokio::time::{Instant, timeout};

use crate::device::Try;
use crate::dispatch::{Dispatcher, bad, data, gone, no_answer};
use crate::items::Found;
use crate::names::find;
use crate::player::{Answer, Ask, Msg, News, Place, why_not};
use crate::session::Session;
use crate::sync::Job;

/// How long a command waits to learn what the other devices do.
const READY: Duration = Duration::from_secs(3);

impl Dispatcher {
    /// Waits until the devices and the queue are known, once per sign-in.
    pub async fn ready(&self, how: Try) -> Result<(), ErrorBody> {
        self.devices.nudge(how);
        let mut world = self.devices.world.subscribe();
        let ready = async {
            loop {
                {
                    let world = world.borrow_and_update();
                    if world.synced && world.heard.is_some() {
                        return Ok(());
                    }
                    if let Some(why) = &world.down {
                        return Err(why.clone());
                    }
                }
                if world.changed().await.is_err() {
                    return Err(gone());
                }
            }
        };
        timeout(READY, ready)
            .await
            .unwrap_or_else(|_| Err(no_answer()))
    }

    /// Waits until the queue here is the server's; `save`: and the server has
    /// this device's place.
    pub async fn settle(&self, how: Try, save: bool) -> Result<(), ErrorBody> {
        self.settle_within(READY, how, save).await
    }

    async fn settle_within(&self, limit: Duration, how: Try, save: bool) -> Result<(), ErrorBody> {
        self.ready(how).await?;
        let (tx, rx) = oneshot::channel();
        self.devices.send_job(Job::Settle(save, tx));
        match timeout(limit, rx).await {
            Ok(Ok(settled)) => settled,
            _ => Err(no_answer()),
        }
    }

    /// For a command that may go on with the queue that rests here: the place,
    /// and whether that queue is the server's. One that is known to be newer is
    /// waited for, or the command fails.
    async fn rested(&self) -> Result<(Place, Result<(), ErrorBody>), ErrorBody> {
        let place = self.place().await?;
        if place.holds {
            return Ok((place, Ok(())));
        }
        let known = self.settle(Try::Act, false).await;
        let place = self.place().await?;
        if known.is_ok() || place.holds || place.remote.is_some() || !place.unread {
            return Ok((place, known));
        }
        self.settle_within(self.devices.tuning.lookup, Try::Act, false)
            .await?;
        Ok((self.place().await?, Ok(())))
    }

    async fn place(&self) -> Result<Place, ErrorBody> {
        self.player.get(Msg::Place).await.ok_or_else(gone)
    }

    pub async fn devices_list(&self) -> Answer {
        self.accounts.session(false).await?;
        self.ready(Try::Look).await?;
        let playing = self.place().await?.playing;
        let mut list = self.devices.world.borrow().data(&self.config);
        for row in list.devices.iter_mut().filter(|row| row.here) {
            row.playing = playing;
        }
        data(&list)
    }

    /// The device that `on` or `to` names; `None` is this one.
    pub async fn target(&self, name: &str) -> Result<Option<DeviceRef>, ErrorBody> {
        let here = |row: &DeviceRow| row.here;
        let found = match self.ready(Try::Act).await {
            Ok(()) => find(&self.devices.world.borrow().rows(&self.config), name)?.clone(),
            // this machine needs no list
            Err(why) => {
                let rows = self.devices.world.borrow().rows(&self.config);
                find(&rows, name)
                    .ok()
                    .filter(|row| here(row) && name.trim().parse::<u32>().is_err())
                    .cloned()
                    .ok_or(why)?
            }
        };
        if found.here {
            return Ok(None);
        }
        if !found.online {
            return Err(offline(&found.name));
        }
        Ok(Some(DeviceRef {
            id: found.id,
            name: found.name,
        }))
    }

    /// `pause`, `toggle`, `next`, `previous`, `seek`, `volume`, `stop` and
    /// `queue.jump`.
    pub async fn steer(&self, session: &Arc<Session>, turn: u64, command: Command) -> Answer {
        let (on, key) = match command {
            Command::Pause(args) => (args.on, Key::Pause),
            Command::Toggle(args) => (args.on, Key::Toggle),
            Command::Next(args) => (args.on, Key::Next),
            Command::Previous(args) => (args.on, Key::Previous),
            Command::Seek(args) => (args.on, Key::Seek(args.to)),
            Command::Volume(args) => (args.on, Key::Volume(args.to)),
            Command::Stop(args) => (args.on, Key::Stop),
            Command::QueueJump(args) => (None, Key::Jump(args)),
            other => return Err(bad(format!("{}: not here", other.name().as_str()))),
        };
        let target = match &on {
            Some(on) => Some(self.target(on).await?),
            None => None,
        };
        self.devices.nudge(Try::Act);
        // what this device has needs nobody else
        if !self.place().await?.holds {
            let (place, known) = match key {
                // these can start the queue that rests here
                Key::Toggle | Key::Next | Key::Previous | Key::Jump(_) => self.rested().await?,
                _ => {
                    let known = self.ready(Try::Act).await;
                    (self.place().await?, known)
                }
            };
            if !place.holds && place.at.is_none() && !matches!(key, Key::Volume(_)) {
                known?;
            }
        }
        let place = self.place().await?;
        let remote = match (target, place.remote) {
            (None, None) => None,
            (None, Some(remote)) => Some(remote),
            (Some(None), None) => None,
            (Some(None), Some(_)) => match key {
                Key::Volume(_) => None,
                // it holds back the music that is on its way here
                Key::Pause | Key::Stop if place.handed => None,
                Key::Toggle => return self.here().await.map(|_| None),
                _ => return Err(nothing_plays()),
            },
            (Some(Some(target)), Some(remote)) if remote.state.device_id == target.id => {
                Some(remote)
            }
            (Some(Some(target)), _) => match key {
                Key::Toggle => return self.move_to(session, target).await.map(|_| None),
                _ => {
                    let message = format!("{}: not playing", target.name);
                    return Err(ErrorBody::new(ErrorCode::NotFound, message));
                }
            },
        };
        if let Some(remote) = remote {
            if let Key::Jump(args) = &key {
                self.ask(Ask::CheckJump(*args)).await?;
            }
            let action = key.action(&remote);
            if action == CommandAction::Pause && on.is_none() {
                // the music may be on its way here from that device
                self.ask(Ask::HoldBack).await?;
            }
            return self.command(session, &remote, action).await;
        }
        let pause = key == Key::Pause;
        let coming = self.coming.load(std::sync::atomic::Ordering::Acquire) > 0;
        match self.ask(key.local(turn)).await {
            // it holds back the music that is on its way
            Err(err) if pause && coming && err.code == ErrorCode::NotFound => Ok(None),
            answer => answer,
        }
    }

    /// Sends a command to the device that plays.
    async fn command(
        &self,
        session: &Arc<Session>,
        device: &DeviceView,
        action: CommandAction,
    ) -> Answer {
        self.post(session, &name_of(device), action).await?;
        self.ask(Ask::Sent(device.state.device_id.clone(), action))
            .await
    }

    async fn post(
        &self,
        session: &Arc<Session>,
        device: &DeviceRef,
        action: CommandAction,
    ) -> Result<(), ErrorBody> {
        let command = PlayerCommand {
            device_id: device.id.clone(),
            action,
            from: Some(self.config.device().id),
        };
        let sent = timeout(self.devices.tuning.call, session.api.command(&command)).await;
        self.called(session, device, sent.unwrap_or_else(|_| Err(slow())))
    }

    /// An error says which device it is about.
    fn called<T>(
        &self,
        session: &Arc<Session>,
        device: &DeviceRef,
        answer: Result<T, ApiError>,
    ) -> Result<T, ErrorBody> {
        answer.map_err(|err| match err {
            ApiError::DeviceOffline => offline(&device.name),
            err => self.accounts.failed(session, &err),
        })
    }

    /// `play` without a name.
    pub async fn resume(&self, session: &Arc<Session>, on: Option<String>) -> Answer {
        let target = match &on {
            Some(on) => Some(self.target(on).await?),
            None => None,
        };
        self.devices.nudge(Try::Act);
        let (place, known) = self.rested().await?;
        match (target, place.remote) {
            (Some(None), Some(_)) => return self.here().await,
            (Some(Some(target)), remote)
                if remote
                    .as_ref()
                    .is_none_or(|remote| remote.state.device_id != target.id) =>
            {
                return self.move_to(session, target).await;
            }
            (_, Some(remote)) => {
                self.command(session, &remote, CommandAction::Play).await?;
                return played(name_of(&remote), remote.state.blocked, None);
            }
            _ => {}
        }
        if !place.holds && place.at.is_none() {
            known?;
        }
        self.ask(Ask::Resume).await?;
        played(self.config.device(), false, None)
    }

    pub async fn here(&self) -> Answer {
        self.accounts.session(true).await?;
        let (place, known) = self.rested().await?;
        if !place.holds {
            // not over a queue that nobody here has seen
            known?;
        }
        self.ask(Ask::Here).await?;
        played(self.config.device(), false, None)
    }

    /// `devices.send`.
    pub async fn send(&self, to: &str) -> Answer {
        let session = self.accounts.session(true).await?;
        match self.target(to).await? {
            Some(target) => self.move_to(&session, target).await,
            None => self.here().await,
        }
    }

    /// Moves what plays to another device. The music here stops once that one
    /// has it.
    async fn move_to(&self, session: &Arc<Session>, target: DeviceRef) -> Answer {
        self.settle(Try::Act, true).await?;
        let place = self.place().await?;
        let at = match &place.remote {
            Some(remote) if remote.state.device_id == target.id => {
                return played(target, remote.state.blocked, None);
            }
            Some(remote) => {
                let index = u32::try_from(remote.state.index).ok();
                index.map(|index| (index, remote.state.position_ms))
            }
            None => place.at,
        };
        let (index, position_ms) = at.ok_or_else(nothing_plays)?;
        let since = Instant::now();
        let transfer = CommandAction::Transfer { index, position_ms };
        self.post(session, &target, transfer).await?;
        let blocked = self.started(&target, since, None).await?;
        let moved = Ask::MovedTo(target.id.clone(), place.presses, place.owner);
        self.ask(moved).await?;
        played(target, blocked, None)
    }

    /// Plays new tracks on another device. The server writes the queue and
    /// tells the device, or does neither.
    pub async fn hand_off(
        &self,
        session: &Arc<Session>,
        turn: u64,
        target: &DeviceRef,
        found: Found,
        context: Option<QueueContext>,
    ) -> Answer {
        // the server would replace the queue with tracks the device cannot start
        let queued = &found.tracks[..found.tracks.len().min(tagave_api::QUEUE_MAX_ITEMS)];
        if !queued.iter().any(|track| track.track.available) {
            return Err(ErrorBody::new(ErrorCode::NotFound, why_not(queued)));
        }
        self.ask(Ask::Elsewhere(turn)).await?;
        let of = found.tracks.len() as u32;
        let tracks = found.tracks.into_iter().take(tagave_api::QUEUE_MAX_ITEMS);
        let items = tracks.map(|track| QueueItem {
            id: track.track.local_track_id,
            origin: tagave_api::Origin::Context,
        });
        let handoff = Handoff {
            device_id: target.id.clone(),
            items: items.collect(),
            context,
            index: 0,
            position_ms: 0,
        };
        let since = Instant::now();
        // it looks every album up
        let written = timeout(self.devices.tuning.lookup, session.api.handoff(&handoff)).await;
        let revision = self.called(session, target, written.unwrap_or_else(|_| Err(slow())))?;
        // the event stream says so too, unless it is down
        let event = QueueEvent {
            device_id: Some(target.id.clone()),
            revision,
            mode: QueueChange::Play,
        };
        let event = News::Event(tagave_api::PlayerEvent::Queue(event));
        self.player.send(Msg::News(session.clone(), event));
        let blocked = self.started(target, since, Some(&handoff.items)).await?;
        let tracks = handoff.items.len() as u32;
        let queued = Queued {
            tracks,
            total: (!found.truncated).then_some(of),
            truncated: found.truncated || tracks < of,
        };
        played(target.clone(), blocked, Some(queued))
    }

    /// Waits until a device says that it plays, one of `items` if given, or
    /// that it waits for a tap (true).
    async fn started(
        &self,
        target: &DeviceRef,
        since: Instant,
        items: Option<&[QueueItem]>,
    ) -> Result<bool, ErrorBody> {
        let mut world = self.devices.world.subscribe();
        let started = async {
            loop {
                {
                    let world = world.borrow_and_update();
                    let mut devices = world.devices.iter();
                    let device = devices.find(|d| d.state.device_id == target.id);
                    if let (Some(device), Some(heard)) = (device, world.heard) {
                        let age = Duration::from_millis(device.age_ms);
                        let fresh = heard.checked_sub(age).is_some_and(|at| at >= since);
                        let state = &device.state;
                        let track = state.track.as_ref().map(|track| &track.local_track_id);
                        let right = items
                            .is_none_or(|items| items.iter().any(|item| Some(&item.id) == track));
                        if fresh && right && device.online && (state.playing || state.blocked) {
                            return !state.playing;
                        }
                    }
                }
                if world.changed().await.is_err() {
                    return std::future::pending().await;
                }
            }
        };
        timeout(self.devices.tuning.respond, started)
            .await
            .map_err(|_| {
                let message = format!("{}: not responding", target.name);
                ErrorBody::new(ErrorCode::DeviceOffline, message)
            })
    }
}

/// A command for whichever device plays.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Key {
    Pause,
    Toggle,
    Stop,
    Next,
    Previous,
    Seek(SeekTo),
    Volume(VolTo),
    Jump(tagave_proto::QueueJumpArgs),
}

impl Key {
    fn local(self, turn: u64) -> Ask {
        match self {
            Self::Pause => Ask::Pause(turn),
            Self::Toggle => Ask::Toggle(turn),
            Self::Stop => Ask::Stop(turn),
            Self::Next => Ask::Next,
            Self::Previous => Ask::Previous,
            Self::Seek(to) => Ask::Seek(to),
            Self::Volume(to) => Ask::Volume(to),
            Self::Jump(args) => Ask::Jump(args),
        }
    }

    /// The server knows no steps, no toggle and no stop.
    fn action(self, device: &DeviceView) -> CommandAction {
        let state = &device.state;
        match self {
            Self::Toggle if !state.playing => CommandAction::Play,
            Self::Pause | Self::Toggle | Self::Stop => CommandAction::Pause,
            Self::Next => CommandAction::Next,
            Self::Previous => CommandAction::Previous,
            Self::Seek(to) => {
                let ms = match to {
                    SeekTo::Abs(ms) => ms,
                    SeekTo::Rel(by) => state.position_ms.saturating_add_signed(by),
                };
                CommandAction::Seek {
                    position_ms: ms.min(MAX_SEEK_MS.into()),
                }
            }
            Self::Volume(VolTo::Abs(volume)) => CommandAction::Volume(volume),
            Self::Volume(VolTo::Rel(by)) => {
                let volume = i16::from(state.volume) + i16::from(by);
                CommandAction::Volume(volume.clamp(0, 100) as u8)
            }
            Self::Jump(args) => CommandAction::Index(args.index),
        }
    }
}

fn name_of(device: &DeviceView) -> DeviceRef {
    DeviceRef {
        id: device.state.device_id.clone(),
        name: device.state.name.clone(),
    }
}

fn played(device: DeviceRef, waiting_for_tap: bool, queued: Option<Queued>) -> Answer {
    data(&PlayData {
        device,
        waiting_for_tap,
        queued,
    })
}

fn offline(name: &str) -> ErrorBody {
    ErrorBody::new(ErrorCode::DeviceOffline, format!("{name}: not online"))
}

fn nothing_plays() -> ErrorBody {
    ErrorBody::new(ErrorCode::NotFound, "Nothing is playing")
}

fn slow() -> ApiError {
    ApiError::Net("timed out".into())
}
