//! What the screen knows and shows, and what its keys ask the daemon for.
//! No threads and no terminal here: the loop in `mod.rs` feeds it keys and
//! what the daemon said, and sends the requests it makes.

use std::cell::Cell;
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{Duration, Instant};

use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use serde::de::DeserializeOwned;
use serde_json::Value;
use tagave_proto::{
    Choice, Command, ConfigGetArgs, ConfigSetArgs, DeviceView, DevicesData, Empty, ErrorBody,
    ErrorCode, EventBody, FindArgs, ItemRef, PlayArgs, PlayData, PlayState, QueueData,
    QueueJumpArgs, QueueMoveArgs, QueueRemoveArgs, SearchData, SeekArgs, SeekTo, SendArgs, Status,
    TargetArgs, VolTo, VolumeArgs,
};

use super::art::{Cover, Protocol};
use super::keys::{Action, Keys, Scope};
use super::link::{self, Heard};
use super::theme::{Colours, Depth, Theme};
use crate::out;

/// How long a message stays.
const FLASH: Duration = Duration::from_secs(5);
/// How often the position is read again while music plays.
const SYNC: Duration = Duration::from_secs(5);
/// The longest wait before a server that is away is looked at again.
const RECHECK_MAX: Duration = Duration::from_secs(300);
/// An edit of the queue that the next read does not show is given up then.
const EDIT: Duration = Duration::from_secs(2);
/// A play that takes longer shows `waiting…`.
const SLOW: Duration = Duration::from_secs(1);
const SEEK_MS: i64 = 10_000;
const VOLUME: i8 = 5;
/// Keys pressed in the queue while an edit is on its way.
const BACKLOG: usize = 16;
/// The longest search.
const QUERY: usize = 200;

/// Where an answer goes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum To {
    Steer,
    Edit,
    Layout,
    /// Music that goes somewhere: `play`, `devices.send`, `devices.here`.
    Go,
    Find(u64),
    /// With the number of states seen when it was asked.
    Status(u64),
    Queue,
    Devices(u64),
    Settings,
    /// The cover's address.
    Cover(String),
}

impl To {
    /// A command that does something, unlike one that reads.
    pub fn acts(&self) -> bool {
        matches!(self, Self::Steer | Self::Edit | Self::Layout | Self::Go)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Request {
    pub to: To,
    pub command: Command,
}

/// What the config says about the screen.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Settings {
    pub panes: bool,
    pub keys: Vec<(String, String)>,
    pub colours: Colours,
}

/// What the terminal is like.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Look {
    pub light: bool,
    pub depth: Depth,
    pub art: Protocol,
}

impl Default for Look {
    fn default() -> Self {
        Self {
            light: false,
            depth: Depth::True,
            art: Protocol::Blocks,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum View {
    Main,
    Queue,
    Devices,
    Search,
    Help,
}

#[derive(Clone, Debug, Default)]
pub struct Search {
    pub text: String,
    /// The field has the keys; else the results do.
    pub typing: bool,
    /// `None` before the first search.
    pub results: Option<Vec<Choice>>,
    pub at: usize,
    seq: u64,
    pub waiting: bool,
}

impl Search {
    /// No results, and none of an older search either.
    fn clear(&mut self) {
        self.seq += 1;
        self.results = None;
        self.at = 0;
        self.waiting = false;
    }
}

pub struct App {
    pub look: Look,
    pub theme: Theme,
    pub keys: Keys,
    /// The layout set; a small window shows the column anyway.
    pub panes: bool,
    /// The config was read, or there is no daemon to read it from.
    pub settled: bool,
    pub view: View,
    pub status: Option<Status>,
    /// When `status` came.
    since: Instant,
    states: u64,
    status_reading: bool,
    synced: Instant,
    pub queue: QueueData,
    queue_reading: bool,
    queue_again: bool,
    /// The marked entry and its track; `None` is the one that plays.
    queue_at: Option<(usize, String)>,
    /// The queue's revision when an edit was sent.
    editing: Option<(u64, Instant)>,
    backlog: VecDeque<Action>,
    pub devices: Vec<DeviceView>,
    device_reads: u64,
    pub device_at: usize,
    pub search: Search,
    /// Why there is no daemon.
    pub down: Option<String>,
    /// Not signed in, or no server.
    pub trouble: Option<String>,
    /// When to ask for the devices again, to see if the server is back.
    recheck: Option<Instant>,
    /// Rechecks in a row that found it away.
    rechecks: u32,
    /// The first line shown of the key list; drawing keeps it in range.
    pub help_at: Cell<usize>,
    flash: Option<(String, Instant)>,
    /// Music on its way somewhere, since then.
    going: Vec<Instant>,
    pub cover: Option<(String, Arc<Cover>)>,
    cover_asked: Option<String>,
    /// The window, as last drawn.
    pub size: (u16, u16),
    /// A cell's width and height in pixels, for the cover's shape.
    pub cell: (u16, u16),
    out: Vec<Request>,
}

/// A cell's pixels when the terminal does not say.
const CELL: (u16, u16) = (10, 20);

impl App {
    pub fn new(look: Look, now: Instant) -> Self {
        Self {
            look,
            theme: Theme::new(look.light, look.depth, &Colours::default()).0,
            keys: Keys::default(),
            panes: false,
            settled: false,
            view: View::Main,
            status: None,
            since: now,
            states: 0,
            status_reading: false,
            synced: now,
            queue: QueueData {
                revision: 0,
                index: -1,
                items: Vec::new(),
            },
            queue_reading: false,
            queue_again: false,
            queue_at: None,
            editing: None,
            backlog: VecDeque::new(),
            devices: Vec::new(),
            device_reads: 0,
            device_at: 0,
            search: Search::default(),
            down: None,
            trouble: None,
            recheck: None,
            rechecks: 0,
            help_at: Cell::new(0),
            flash: None,
            going: Vec::new(),
            cover: None,
            cover_asked: None,
            size: (80, 24),
            cell: CELL,
            out: Vec::new(),
        }
    }

    /// The requests made since the last call.
    pub fn take(&mut self) -> Vec<Request> {
        std::mem::take(&mut self.out)
    }

    /// The panes are shown: set, and room for them.
    pub fn shows_panes(&self) -> bool {
        self.panes && self.size.0 >= 60 && self.size.1 >= 8
    }

    pub fn resize(&mut self, width: u16, height: u16) {
        self.size = (width, height);
        self.want_cover();
    }

    /// Where the music is now, as far as is known.
    pub fn position(&self, now: Instant) -> u64 {
        let Some(status) = &self.status else { return 0 };
        let mut ms = status.position_ms;
        if status.state == PlayState::Playing && status.waiting.is_none() {
            ms += now.saturating_duration_since(self.since).as_millis() as u64;
        }
        let length = status.track.as_ref().and_then(|track| track.duration_ms);
        length.map_or(ms, |length| ms.min(length))
    }

    /// The line at the bottom: what went wrong, or what happens.
    pub fn note(&self, now: Instant) -> Option<String> {
        let slow = self
            .going
            .iter()
            .any(|since| now.duration_since(*since) >= SLOW);
        let flash = self.flash.as_ref().map(|(text, _)| text.clone());
        // a message goes by itself; what is wrong shows again after it
        let note = self.down.clone().or(flash).or(self.trouble.clone());
        let silent = self
            .status
            .as_ref()
            .and_then(|status| status.waiting.clone());
        note.or(silent)
            .or(slow.then(|| "waiting…".into()))
            .map(|note| out::clean(&note))
    }

    /// The marked entry of the queue.
    pub fn queue_cursor(&self) -> usize {
        let last = self.queue.items.len().saturating_sub(1);
        let at = match &self.queue_at {
            Some((at, _)) => *at,
            None => usize::try_from(self.queue.index).unwrap_or(0),
        };
        at.min(last)
    }

    /// When something on the screen changes by itself, after `now`: what was
    /// due by then, [`App::tick`] has done.
    pub fn wake(&self, now: Instant) -> Option<Instant> {
        let mut times = Vec::new();
        if let Some((_, until)) = &self.flash {
            times.push(*until);
        }
        times.extend(self.recheck);
        times.extend(self.going.iter().map(|since| *since + SLOW));
        if let Some((_, since)) = &self.editing {
            times.push(*since + EDIT);
        }
        if let Some(status) = &self.status
            && status.state == PlayState::Playing
        {
            let at = self.position(now);
            let length = status.track.as_ref().and_then(|track| track.duration_ms);
            if status.waiting.is_none() && length.is_none_or(|length| at < length) {
                times.push(now + Duration::from_millis(1000 - at % 1000 + 1));
            }
            times.push(self.synced + SYNC);
        }
        times.into_iter().filter(|time| *time > now).min()
    }

    /// Time passed: messages go, and the position is read again now and then.
    pub fn tick(&mut self, now: Instant) {
        if self.flash.as_ref().is_some_and(|(_, until)| *until <= now) {
            self.flash = None;
        }
        if self.editing.is_some_and(|(_, since)| now >= since + EDIT) {
            self.edit_done();
        }
        if self.recheck.is_some_and(|at| at <= now) {
            self.recheck = None;
            self.read_devices();
        }
        let playing = self
            .status
            .as_ref()
            .is_some_and(|s| s.state == PlayState::Playing);
        if playing && now >= self.synced + SYNC && !self.status_reading && self.down.is_none() {
            self.read_status(now);
        }
    }

    fn flash(&mut self, text: impl Into<String>, now: Instant) {
        self.flash = Some((out::clean(&text.into()), now + FLASH));
    }

    fn ask(&mut self, to: To, command: Command) {
        self.out.push(Request { to, command });
    }

    fn steer(&mut self, command: Command) {
        self.ask(To::Steer, command);
    }

    fn read_status(&mut self, now: Instant) {
        self.status_reading = true;
        self.synced = now;
        self.ask(To::Status(self.states), Command::Status(Empty {}));
    }

    fn read_queue(&mut self) {
        if self.queue_reading {
            self.queue_again = true;
        } else {
            self.queue_reading = true;
            self.ask(To::Queue, Command::QueueList(Empty {}));
        }
    }

    fn read_devices(&mut self) {
        self.ask(
            To::Devices(self.device_reads),
            Command::DevicesList(Empty {}),
        );
    }

    /// After 5 s, then 10, 20 and so on, up to 5 minutes.
    fn recheck_later(&mut self, now: Instant) {
        if self.recheck.is_none() {
            let wait = SYNC * 2u32.pow(self.rechecks.min(6));
            self.recheck = Some(now + wait.min(RECHECK_MAX));
            self.rechecks += 1;
        }
    }

    /// There are devices again, or a new daemon.
    fn found(&mut self) {
        self.recheck = None;
        self.rechecks = 0;
    }

    /// Pasted text: words for the search field, and nothing anywhere else.
    pub fn paste(&mut self, text: &str) {
        if self.view == View::Search && self.search.typing {
            let blank = |c: char| if c.is_whitespace() { ' ' } else { c };
            let text: String = text.replace("\r\n", "\n").chars().map(blank).collect();
            let room = QUERY.saturating_sub(self.search.text.chars().count());
            let text = out::clean(&text);
            self.search.text.extend(text.chars().take(room));
        }
    }

    /// A key; true when the screen is to close.
    pub fn key(&mut self, key: KeyEvent, now: Instant) -> bool {
        let leave = self.press(key, now);
        if self.view != View::Queue {
            // they were meant for the queue as it was shown
            self.backlog.clear();
        }
        leave
    }

    fn press(&mut self, key: KeyEvent, now: Instant) -> bool {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        if ctrl && key.code == KeyCode::Char('c') {
            return true;
        }
        if self.view == View::Search && self.search.typing {
            self.type_key(key);
            return false;
        }
        if key.code == KeyCode::Esc {
            if self.view == View::Main {
                return true;
            }
            self.view = View::Main;
            return false;
        }
        if self.view == View::Search {
            match key.code {
                KeyCode::Char(c @ '1'..='9') if !ctrl => {
                    let row = c as usize - '1' as usize;
                    self.play_result(row, now);
                    return false;
                }
                KeyCode::Backspace => {
                    self.search.typing = true;
                    return false;
                }
                _ => {}
            }
        }
        let scope = match self.view {
            View::Main => Scope::Main,
            View::Queue => Scope::Queue,
            View::Devices => Scope::Devices,
            View::Search => Scope::Results,
            View::Help => Scope::Help,
        };
        let Some(action) = self.keys.action(key, scope) else {
            return false;
        };
        let queue_key = matches!(
            action,
            Action::Up
                | Action::Down
                | Action::Select
                | Action::Remove
                | Action::MoveDown
                | Action::MoveUp
        );
        if self.view == View::Queue && queue_key && self.editing.is_some() {
            if self.backlog.len() < BACKLOG {
                self.backlog.push_back(action);
            }
            return false;
        }
        self.act(action, now)
    }

    fn act(&mut self, action: Action, now: Instant) -> bool {
        let rel = |ms| {
            Command::Seek(SeekArgs {
                to: SeekTo::Rel(ms),
                on: None,
            })
        };
        let vol = |by| {
            Command::Volume(VolumeArgs {
                to: VolTo::Rel(by),
                on: None,
            })
        };
        let here = TargetArgs::default;
        match action {
            Action::Leave => return true,
            Action::Toggle => self.steer(Command::Toggle(here())),
            Action::Next => self.steer(Command::Next(here())),
            Action::Previous => self.steer(Command::Previous(here())),
            Action::Forward => self.steer(rel(SEEK_MS)),
            Action::Back => self.steer(rel(-SEEK_MS)),
            Action::Louder => self.steer(vol(VOLUME)),
            Action::Quieter => self.steer(vol(-VOLUME)),
            Action::Search => {
                // from the results the query is edited
                if self.view != View::Search {
                    self.view = View::Search;
                    self.search.clear();
                    self.search.text.clear();
                }
                self.search.typing = true;
            }
            Action::Queue => {
                self.view = if self.view == View::Queue {
                    View::Main
                } else {
                    View::Queue
                };
                self.queue_at = None;
            }
            Action::Devices => {
                self.view = if self.view == View::Devices {
                    View::Main
                } else {
                    View::Devices
                };
                self.device_at = self
                    .devices
                    .iter()
                    .position(|d| self.plays_on(d))
                    .unwrap_or(0);
                self.read_devices();
            }
            Action::Help => {
                self.view = if self.view == View::Help {
                    View::Main
                } else {
                    View::Help
                };
                self.help_at.set(0);
            }
            Action::Layout => {
                self.panes = !self.panes;
                let value = if self.panes { "panes" } else { "column" };
                let set = ConfigSetArgs {
                    key: "layout".into(),
                    value: value.into(),
                };
                self.ask(To::Layout, Command::ConfigSet(set));
                self.want_cover();
            }
            Action::Up | Action::Down => self.step(if action == Action::Up { -1 } else { 1 }),
            Action::Select => match self.view {
                View::Queue => self.jump(),
                View::Devices => self.send_to(now),
                View::Search => self.play_result(self.search.at, now),
                _ => {}
            },
            Action::Remove => self.remove(),
            Action::MoveDown => self.shift(1),
            Action::MoveUp => self.shift(-1),
            Action::Here => self.go(Command::DevicesHere(Empty {}), now),
        }
        false
    }

    fn type_key(&mut self, key: KeyEvent) {
        let search = &mut self.search;
        match key.code {
            KeyCode::Esc => self.view = View::Main,
            KeyCode::Enter => {
                let words: Vec<String> = search.text.split_whitespace().map(String::from).collect();
                if words.is_empty() {
                    return;
                }
                search.clear();
                search.waiting = true;
                search.typing = false;
                let find = FindArgs {
                    kind: None,
                    query: words,
                };
                let seq = search.seq;
                self.ask(To::Find(seq), Command::Search(find));
            }
            KeyCode::Backspace => {
                search.text.pop();
            }
            KeyCode::Char(c)
                if key.modifiers.difference(KeyModifiers::SHIFT).is_empty()
                    && search.text.chars().count() < QUERY =>
            {
                search.text.push(c);
            }
            _ => {}
        }
    }

    fn step(&mut self, by: isize) {
        let (at, len) = match self.view {
            View::Queue => (self.queue_cursor(), self.queue.items.len()),
            View::Devices => (self.device_at, self.devices.len()),
            View::Search => (
                self.search.at,
                self.search.results.as_ref().map_or(0, Vec::len),
            ),
            View::Help => {
                let at = self.help_at.get().saturating_add_signed(by);
                self.help_at.set(at);
                return;
            }
            View::Main => return,
        };
        let at = at.saturating_add_signed(by).min(len.saturating_sub(1));
        match self.view {
            View::Queue => self.mark(at),
            View::Devices => self.device_at = at,
            _ => self.search.at = at,
        }
    }

    fn mark(&mut self, at: usize) {
        self.queue_at = self.queue.items.get(at).map(|track| (at, track.id.clone()));
    }

    fn jump(&mut self) {
        if self.queue.items.is_empty() {
            return;
        }
        let index = self.queue_cursor() as u32;
        let jump = QueueJumpArgs {
            index,
            revision: Some(self.queue.revision),
        };
        self.steer(Command::QueueJump(jump));
    }

    fn remove(&mut self) {
        if self.queue.items.is_empty() {
            return;
        }
        let at = self.queue_cursor();
        let remove = QueueRemoveArgs {
            indexes: vec![at as u32],
            revision: Some(self.queue.revision),
        };
        // the mark stays where it was, on the next entry
        let next = self
            .queue
            .items
            .get(at + 1)
            .or(at.checked_sub(1).and_then(|at| self.queue.items.get(at)));
        let at = if at + 1 < self.queue.items.len() {
            at
        } else {
            at.saturating_sub(1)
        };
        self.queue_at = next.map(|track| (at, track.id.clone()));
        self.edit(Command::QueueRemove(remove));
    }

    fn shift(&mut self, by: isize) {
        let from = self.queue_cursor();
        let Some(to) = from
            .checked_add_signed(by)
            .filter(|to| *to < self.queue.items.len())
        else {
            return;
        };
        let id = self.queue.items[from].id.clone();
        let args = QueueMoveArgs {
            from: from as u32,
            to: to as u32,
            revision: Some(self.queue.revision),
        };
        self.queue_at = Some((to, id));
        self.edit(Command::QueueMove(args));
    }

    fn edit(&mut self, command: Command) {
        self.editing = Some((self.queue.revision, Instant::now()));
        self.ask(To::Edit, command);
    }

    /// The queue the edit led to is here, or the edit failed: the keys that
    /// waited go on, in the queue and nowhere else.
    fn edit_done(&mut self) {
        self.editing = None;
        while self.editing.is_none() {
            match self.backlog.pop_front() {
                Some(Action::Up) => self.mark(self.queue_cursor().saturating_sub(1)),
                Some(Action::Down) => {
                    let last = self.queue.items.len().saturating_sub(1);
                    self.mark((self.queue_cursor() + 1).min(last));
                }
                Some(Action::Select) => self.jump(),
                Some(Action::Remove) => self.remove(),
                Some(Action::MoveDown) => self.shift(1),
                Some(Action::MoveUp) => self.shift(-1),
                Some(_) => {}
                None => break,
            }
        }
    }

    fn send_to(&mut self, now: Instant) {
        if let Some(device) = self.devices.get(self.device_at) {
            let to = SendArgs {
                to: device.id.clone(),
            };
            self.go(Command::DevicesSend(to), now);
            self.view = View::Main;
        }
    }

    fn play_result(&mut self, row: usize, now: Instant) {
        let results = self.search.results.as_deref().unwrap_or_default();
        let Some(choice) = results.get(row) else {
            return;
        };
        let item = ItemRef::from(choice);
        let play = PlayArgs {
            item: Some(item),
            ..PlayArgs::default()
        };
        self.go(Command::Play(play), now);
        self.view = View::Main;
    }

    fn go(&mut self, command: Command, now: Instant) {
        self.going.push(now);
        self.ask(To::Go, command);
    }

    /// `device` is the one that plays now.
    pub fn plays_on(&self, device: &DeviceView) -> bool {
        self.status.as_ref().is_some_and(|status| {
            status.device.id == device.id && status.state == PlayState::Playing
        })
    }

    pub fn heard(&mut self, heard: Heard, now: Instant) {
        match heard {
            Heard::Up => {
                self.down = None;
                self.trouble = None;
                self.found();
                self.flash = None;
                self.cover_asked = None;
                // first, so the layout is right from the first frame
                let layout = ConfigGetArgs {
                    key: "layout".into(),
                };
                self.ask(To::Settings, Command::ConfigGet(layout));
                self.read_status(now);
                self.read_queue();
                self.read_devices();
            }
            Heard::Down(why) => {
                self.settled = true;
                self.recheck = None;
                self.down = Some(why);
                self.status = None;
                self.queue.items.clear();
                self.queue.index = -1;
                self.devices.clear();
                self.editing = None;
                self.backlog.clear();
                self.status_reading = false;
                self.queue_reading = false;
                self.cover = None;
            }
            Heard::Event(EventBody::State(status)) => {
                self.states += 1;
                self.set_status(status, now);
            }
            Heard::Event(EventBody::Queue(queue)) => {
                if queue.revision != self.queue.revision || self.queue.items.is_empty() {
                    self.read_queue();
                }
            }
            Heard::Event(EventBody::Devices(data)) => {
                self.device_reads += 1;
                self.set_devices(data);
                // signed in again
                if self.status.is_none() && !self.status_reading {
                    self.read_status(now);
                }
            }
            Heard::Event(EventBody::Error(err)) => {
                self.failed(&err, now);
                if err.code == ErrorCode::Server {
                    // it may have given the connection up
                    self.recheck_later(now);
                }
            }
            Heard::Event(_) => {}
            Heard::Reply(to, answer) => self.reply(to, answer, now),
            Heard::Settings(settings) => self.settings(&settings, now),
            Heard::Cover(url, cover) => {
                if self.cover_asked.as_ref() == Some(&url) {
                    self.cover = cover.map(|cover| (url, cover));
                }
            }
        }
        self.want_cover();
    }

    pub fn settings(&mut self, settings: &Settings, now: Instant) {
        self.settled = true;
        self.panes = settings.panes;
        let (keys, mut wrong) = Keys::new(&settings.keys);
        let (theme, colours) = Theme::new(self.look.light, self.look.depth, &settings.colours);
        wrong.extend(colours);
        self.keys = keys;
        self.theme = theme;
        if !wrong.is_empty() {
            self.flash(wrong.join(" · "), now);
        }
    }

    fn set_status(&mut self, status: Status, now: Instant) {
        self.queue.index = status.index;
        self.status = Some(status);
        self.since = now;
    }

    fn set_devices(&mut self, data: DevicesData) {
        // the mark stays on its device
        let marked = self.devices.get(self.device_at).map(|d| d.id.clone());
        self.devices = data.devices;
        let found = self
            .devices
            .iter()
            .position(|d| Some(&d.id) == marked.as_ref());
        let last = self.devices.len().saturating_sub(1);
        self.device_at = found.unwrap_or(self.device_at.min(last));
        // the server answers again, or went away later
        self.trouble = data.away.map(|why| out::clean(&why));
        self.found();
        if self.cover.is_none() && self.trouble.is_none() {
            self.cover_asked = None;
        }
    }

    /// What the daemon says went wrong.
    fn failed(&mut self, err: &ErrorBody, now: Instant) {
        match err.code {
            ErrorCode::NotSignedIn | ErrorCode::KeychainLocked | ErrorCode::NoPlayer => {
                self.trouble = Some(out::clean(&err.message));
            }
            // the daemon stopped: the events say so
            ErrorCode::Unknown if self.down.is_some() => {}
            _ => self.flash(&err.message, now),
        }
    }

    fn reply(&mut self, to: To, answer: Result<Value, ErrorBody>, now: Instant) {
        match (to, answer) {
            (To::Status(seen), answer) => {
                self.status_reading = false;
                match answer.map(read::<Status>) {
                    Ok(Some(status)) if seen == self.states => self.set_status(status, now),
                    Err(err) if err.code != ErrorCode::Unknown => self.failed(&err, now),
                    _ => {}
                }
            }
            (To::Queue, answer) => {
                self.queue_reading = false;
                if let Ok(Some(queue)) = answer.map(read::<QueueData>) {
                    self.set_queue(queue);
                }
                if std::mem::take(&mut self.queue_again) {
                    self.read_queue();
                }
            }
            (To::Devices(seen), Ok(data)) => {
                if let Some(data) = read::<DevicesData>(data).filter(|_| seen == self.device_reads)
                {
                    self.set_devices(data);
                }
            }
            // the devices that came meanwhile say more
            (To::Devices(seen), Err(_)) if seen != self.device_reads => {}
            (To::Devices(_), Err(err)) => match err.code {
                // it was not asked
                ErrorCode::Unknown if self.trouble.is_none() => self.recheck = None,
                ErrorCode::Unknown => self.recheck_later(now),
                // asking again could open the keychain's prompt each time; a
                // sign-in is told
                ErrorCode::NotSignedIn | ErrorCode::KeychainLocked => {
                    self.trouble = Some(out::clean(&err.message));
                }
                _ => {
                    self.trouble = Some(out::clean(&err.message));
                    self.recheck_later(now);
                }
            },
            (To::Edit, Err(err)) => {
                let text = if err.code == ErrorCode::Busy {
                    "The queue changed".into()
                } else {
                    err.message.clone()
                };
                self.backlog.clear();
                self.editing = None;
                self.flash(text, now);
                self.read_queue();
            }
            (To::Go, answer) => {
                self.going.pop();
                match answer {
                    Ok(data) => {
                        let lines = read::<PlayData>(data).map(|data| out::played(&data));
                        if let Some(lines) = lines.filter(|lines| !lines.is_empty()) {
                            self.flash(lines.join(" · "), now);
                        }
                    }
                    Err(err) => self.failed(&err, now),
                }
            }
            (To::Find(seq), answer) if seq == self.search.seq => {
                self.search.waiting = false;
                self.search.at = 0;
                match answer {
                    Ok(data) => {
                        let found = read::<SearchData>(data).map(|data| data.results);
                        self.search.results = Some(found.unwrap_or_default());
                    }
                    Err(err) => {
                        self.search.results = Some(Vec::new());
                        self.failed(&err, now);
                    }
                }
            }
            (To::Steer | To::Layout, Err(err)) => self.failed(&err, now),
            _ => {}
        }
    }

    fn set_queue(&mut self, queue: QueueData) {
        let changed = queue.revision != self.queue.revision;
        self.queue = queue;
        if let Some(status) = &self.status {
            self.queue.index = status.index;
        }
        // the marked track, where it went
        if let Some((at, id)) = self.queue_at.take() {
            let items = &self.queue.items;
            let found = items.iter().enumerate().filter(|(_, track)| track.id == id);
            let nearest = found.min_by_key(|(n, _)| n.abs_diff(at)).map(|(n, _)| n);
            let at = nearest.unwrap_or(at.min(items.len().saturating_sub(1)));
            self.queue_at = items.get(at).map(|track| (at, track.id.clone()));
        }
        if changed
            && self
                .editing
                .is_some_and(|(revision, _)| revision != self.queue.revision)
        {
            self.edit_done();
        }
    }

    /// Asks for the cover of what plays, when it is shown.
    fn want_cover(&mut self) {
        let track = self
            .status
            .as_ref()
            .and_then(|status| status.track.as_ref());
        let wanted = track
            .filter(|_| self.shows_panes() && self.look.art != Protocol::Off)
            .and_then(|track| Some((track.cover_url.clone()?, track.id.clone())));
        let Some((url, id)) = wanted else {
            self.cover_asked = None;
            if track.is_some_and(|track| track.cover_url.is_none()) {
                self.cover = None;
            }
            return;
        };
        if self.cover_asked.as_ref() != Some(&url) && self.down.is_none() {
            self.cover_asked = Some(url.clone());
            if self.cover.as_ref().is_some_and(|(shown, _)| *shown != url) {
                self.cover = None;
            }
            self.out.push(link::cover(url, id));
        }
    }
}

fn read<T: DeserializeOwned>(data: Value) -> Option<T> {
    serde_json::from_value(data).ok()
}
