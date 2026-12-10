//! The output, the two decks, and the tracks on them.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, RecvTimeoutError, TryRecvError, channel};
use std::thread;
use std::time::Duration;

use tagave_engine::{At, Curve, DeckCmd, DeckId, Engine, EventRx, Opened, SampleTime, SeekControl};
use tagave_proto::{ErrorBody, ErrorCode, PlayState};

use super::{Player, Settled};
use crate::cancel::CancelOnDrop;
use crate::fetch::NetState;
use crate::loader::Loaded;

/// A start waits for a tenth of a second of audio, so that a slow network
/// does not chop it up, but never longer than this.
const FILL_WAIT: Duration = Duration::from_secs(3);

/// How long a command waits for the output. A missing device is known by then;
/// opening one takes about three times as long.
const QUICK: Duration = Duration::from_millis(100);

/// The engine, while its output is open.
pub(super) struct Live {
    pub engine: Engine,
    pub events: EventRx,
    /// The sound device's name.
    pub device: Option<String>,
    /// A track that fades out while the current one plays.
    pub tail: Option<Slot>,
    /// When each deck has faded to silence after a stop. A load before that
    /// would cut the sound off with a click.
    pub free_at: [SampleTime; 2],
    /// The output lost the device, or refuses commands.
    pub broken: bool,
}

/// An output that was just opened, by a thread of its own.
pub(super) struct NewOutput {
    engine: Engine,
    events: EventRx,
    opened: Option<Opened>,
    /// The configured device.
    wanted: Option<String>,
}

pub(super) type Opening = Receiver<Result<NewOutput, ErrorBody>>;

fn lost(message: impl Into<String>) -> ErrorBody {
    ErrorBody::new(ErrorCode::OutputLost, message)
}

/// The thread that opened the output died.
fn no_answer() -> ErrorBody {
    lost("The audio output failed")
}

/// An entry that plays or is about to.
pub(super) struct Voice {
    pub uid: u64,
    pub sound: Sound,
    /// Where to start; the place itself while nothing is on a deck.
    pub start_ms: u64,
    /// How much was heard; seeks do not count.
    pub heard_ms: f64,
    /// The server was told that it plays.
    pub reported: bool,
    /// It was loaded again after a failure.
    pub retried: bool,
}

pub(super) enum Sound {
    None,
    Loading {
        id: u64,
        stop: CancelOnDrop,
    },
    /// Waits for a free deck.
    Loaded(Box<Loaded>, CancelOnDrop),
    On(Slot),
}

/// A track on a deck.
pub(super) struct Slot {
    pub deck: DeckId,
    pub rate: u32,
    pub control: SeekControl,
    pub total: Option<u64>,
    pub net: Option<Arc<NetState>>,
    /// The cache file it plays from.
    pub cached: Option<PathBuf>,
    /// `total` may be a guess from the bit rate.
    pub guessed: bool,
    /// Stops its download when the slot goes.
    pub _stop: CancelOnDrop,
    /// The frame the last seek went to.
    pub from: u64,
    /// The deck played up to `frame` at engine time `at`.
    pub frame: u64,
    pub at: SampleTime,
    /// `at` still holds: no pause, seek or dry spell since.
    pub synced: bool,
    /// Engine time of the last start; older positions say nothing about it.
    pub since: SampleTime,
    /// The seek under way.
    pub seeking: Option<u64>,
    pub seek_failed: bool,
    /// Start once enough is decoded; the clock's time when that was asked.
    pub waiting: Option<Duration>,
    pub playing: bool,
}

impl Slot {
    /// The frame after its last one, once all of it is decoded.
    pub fn end(&self) -> Option<u64> {
        let written = self.control.written();
        let end = self.from + written;
        if written == 0 {
            // a seek close to the end has yet to be done
            return None;
        }
        // resampling after a seek can be a frame off the length
        self.total.filter(|total| end.abs_diff(*total) <= 2)?;
        Some(end)
    }

    /// The frame after the last one decoded so far.
    pub fn decoded(&self) -> u64 {
        self.from + self.control.written()
    }

    /// Frames decoded and not played yet, or all that are left.
    pub fn has(&self, frames: u64) -> bool {
        self.decoded() >= self.frame + frames || self.end().is_some() || self.control.ended()
    }

    pub fn ms(&self, frames: u64) -> u64 {
        frames * 1000 / u64::from(self.rate)
    }

    fn frames(&self, ms: u64) -> u64 {
        ms * u64::from(self.rate) / 1000
    }
}

impl Voice {
    pub fn new(uid: u64) -> Self {
        Self {
            uid,
            sound: Sound::None,
            start_ms: 0,
            heard_ms: 0.0,
            reported: false,
            retried: false,
        }
    }

    pub fn slot(&self) -> Option<&Slot> {
        match &self.sound {
            Sound::On(slot) => Some(slot),
            _ => None,
        }
    }

    pub fn slot_mut(&mut self) -> Option<&mut Slot> {
        match &mut self.sound {
            Sound::On(slot) => Some(slot),
            _ => None,
        }
    }

    pub fn position_ms(&self) -> u64 {
        let slot = self.slot();
        slot.map_or(self.start_ms, |slot| slot.ms(slot.frame))
    }

    /// It would play, and has no audio from the server yet, or none left.
    pub fn is_dry(&self) -> bool {
        match &self.sound {
            Sound::Loading { .. } => true,
            Sound::On(slot) if slot.net.is_some() => {
                slot.waiting.is_some() || !slot.has(u64::from(slot.rate / 50))
            }
            _ => false,
        }
    }

    /// Takes the sound away and remembers the place.
    fn unload(&mut self) -> Sound {
        self.start_ms = self.position_ms();
        std::mem::replace(&mut self.sound, Sound::None)
    }
}

pub(super) fn fade(to: f32, frames: u32, curve: Curve) -> DeckCmd {
    DeckCmd::Fade { to, frames, curve }
}

pub(super) fn index(deck: DeckId) -> usize {
    match deck {
        DeckId::A => 0,
        DeckId::B => 1,
    }
}

impl Player {
    pub(super) fn send(&mut self, deck: DeckId, at: At, cmd: DeckCmd) {
        if let Some(live) = &mut self.live
            && live.engine.send(deck, at, cmd).is_err()
        {
            // the output has stopped taking commands
            live.broken = true;
        }
    }

    pub(super) fn send_volume(&mut self) {
        if let Some(live) = &mut self.live {
            let volume = f32::from(self.volume) / 100.0;
            live.broken |= live.engine.volume(At::Now, volume).is_err();
        }
    }

    /// Opens the configured output, if none is open, and waits for it.
    pub(super) fn ensure_output(&mut self) -> Result<(), ErrorBody> {
        self.open_output()?;
        match self.opening.take() {
            Some(opening) => self.opened(opening.recv().unwrap_or_else(|_| Err(no_answer()))),
            None => Ok(()),
        }
    }

    /// Starts to open it. A failure that comes at once, as without a sound
    /// device, is the answer; `follow_opening` sees to the rest.
    pub(super) fn begin_output(&mut self) -> Result<(), ErrorBody> {
        if self.opening.is_some() {
            return Ok(());
        }
        self.open_output()?;
        let Some(opening) = &self.opening else {
            return Ok(());
        };
        let result = match opening.recv_timeout(QUICK) {
            Err(RecvTimeoutError::Timeout) => return Ok(()),
            result => result.unwrap_or_else(|_| Err(no_answer())),
        };
        self.opening = None;
        self.opened(result)
    }

    /// On a thread of its own: a device can take long.
    fn open_output(&mut self) -> Result<(), ErrorBody> {
        if self.live.is_some() || self.opening.is_some() {
            return Ok(());
        }
        let wanted = self.parts.config.read().output.clone();
        let output = self.parts.audio.output(wanted.clone());
        let (tx, rx) = channel();
        let open = move || {
            let opened = Engine::new(output.output).map(|(engine, events)| NewOutput {
                engine,
                events,
                opened: (output.opened)(),
                wanted,
            });
            // closes again when nobody wants it any more
            let _ = tx.send(opened.map_err(|err| lost(err.to_string())));
        };
        thread::Builder::new()
            .name("tagave-output".into())
            .spawn(open)
            .map_err(|err| lost(err.to_string()))?;
        self.opening = Some(rx);
        Ok(())
    }

    /// An output that took its time is there, or failed.
    pub(super) fn follow_opening(&mut self) {
        let Some(opening) = &self.opening else { return };
        let result = match opening.try_recv() {
            Err(TryRecvError::Empty) => return,
            result => result.unwrap_or_else(|_| Err(no_answer())),
        };
        self.opening = None;
        let playing = self.state == PlayState::Playing;
        match self.opened(result) {
            Ok(()) if playing => self.sound(),
            Ok(()) => {}
            Err(why) if playing => self.halt(why),
            Err(why) => self.parts.hub.error(why),
        }
    }

    fn opened(&mut self, new: Result<NewOutput, ErrorBody>) -> Result<(), ErrorBody> {
        let NewOutput {
            engine,
            events,
            opened,
            wanted,
        } = new?;
        let missing = wanted.filter(|_| opened.as_ref().is_some_and(|opened| opened.fell_back));
        let device = opened.map(|opened| opened.name);
        if let (Some(missing), Some(device)) = (&missing, &device) {
            let message = format!("Output not found: {missing}. Playing on: {device}");
            self.parts
                .hub
                .error(ErrorBody::new(ErrorCode::NotFound, message));
        }
        self.missing_output = missing;
        self.live = Some(Live {
            engine,
            events,
            device,
            tail: None,
            free_at: [0; 2],
            broken: false,
        });
        self.send_volume();
        Ok(())
    }

    /// Closes the output and drops the engine. The current track keeps its
    /// place.
    pub(super) fn close_output(&mut self) {
        self.stamped = None;
        let audible = self.cur.as_ref().and_then(Voice::slot);
        if audible.is_some_and(|slot| slot.playing) {
            for deck in [DeckId::A, DeckId::B] {
                self.send(deck, At::Now, DeckCmd::Pause);
            }
            // the 10 ms fade and a device's buffer
            thread::sleep(Duration::from_millis(40));
        }
        self.next = None;
        if let Some(cur) = &mut self.cur {
            cur.unload();
        }
        self.live = None;
        self.opening = None;
    }

    pub(super) fn release_when_idle(&mut self) {
        if self.state == PlayState::Playing || self.live.is_none() {
            return;
        }
        let limit = Duration::from_secs(self.parts.config.read().idle_release_s.into());
        if self.parts.clock.now().saturating_sub(self.idle_since) >= limit {
            self.close_output();
        }
    }

    /// Makes the current entry sound: starts its deck, or loads it first.
    /// While the output opens it waits for that: a load needs the rate.
    pub(super) fn sound(&mut self) {
        if self.live.is_none() {
            return;
        }
        let now = self.parts.clock.now();
        let Some(cur) = &mut self.cur else { return };
        if let Sound::On(slot) = &mut cur.sound {
            if slot.net.as_ref().is_none_or(|net| net.failure().is_none()) {
                slot.waiting = Some(now);
                return;
            }
            // its download gave up meanwhile
            let sound = cur.unload();
            self.drop_sound(sound);
        }
        let Some(cur) = &self.cur else { return };
        if matches!(cur.sound, Sound::None) {
            let sound = self.load(cur.uid);
            if let Some(cur) = &mut self.cur {
                cur.sound = sound;
            }
        }
    }

    /// Pauses what sounds. A fade between two tracks ends here.
    pub(super) fn hush(&mut self) {
        self.call_back_handover();
        self.end_fade();
        if let Some(slot) = self.cur.as_mut().and_then(Voice::slot_mut) {
            slot.waiting = None;
            slot.playing = false;
            slot.synced = false;
            let deck = slot.deck;
            self.send(deck, At::Now, DeckCmd::Pause);
        }
    }

    /// Sends the deck to another place; it starts again when enough of the new
    /// audio is there.
    pub(super) fn move_to(&mut self, slot: &mut Slot, ms: u64) {
        let target = slot.frames(ms);
        // past the end is the end: its last 10 ms, then the next track
        let last = |total: u64| total.saturating_sub(u64::from(slot.rate / 100));
        let target = slot.total.map_or(target, |total| target.min(last(total)));
        self.send(slot.deck, At::Now, DeckCmd::Pause);
        self.send(slot.deck, At::Now, DeckCmd::Seek { frame: target });
        slot.seeking = Some(slot.control.generation());
        slot.seek_failed = false;
        slot.from = target;
        slot.frame = target;
        slot.synced = false;
        slot.playing = false;
        slot.waiting = Some(self.parts.clock.now());
    }

    pub(super) fn seek_to(&mut self, ms: u64) {
        self.call_back_handover();
        self.end_fade();
        let Some(mut cur) = self.cur.take() else {
            return;
        };
        let duration = self
            .queue
            .get(cur.uid)
            .and_then(|e| e.track.track.duration_ms);
        let ms = duration.map_or(ms, |duration| ms.min(duration));
        match &mut cur.sound {
            // the decode thread may hang in a read until the network answers
            Sound::On(slot) if slot.net.as_ref().is_some_and(|net| net.stalled()) => {
                let sound = cur.unload();
                self.drop_sound(sound);
                cur.start_ms = ms;
            }
            Sound::On(slot) => self.move_to(slot, ms),
            _ => cur.start_ms = ms,
        }
        self.cur = Some(cur);
        if self.state == PlayState::Playing {
            self.sound();
        }
    }

    /// Starts the current deck once enough is decoded.
    pub(super) fn start_when_ready(&mut self) {
        if self.state != PlayState::Playing {
            return;
        }
        let now = self.parts.clock.now();
        let time = self.live.as_ref().map_or(0, |live| live.engine.now());
        let Some(slot) = self.cur.as_mut().and_then(Voice::slot_mut) else {
            return;
        };
        let Some(since) = slot.waiting else { return };
        if slot.has(u64::from(slot.rate / 10)) || now.saturating_sub(since) > FILL_WAIT {
            slot.waiting = None;
            slot.playing = true;
            slot.synced = false;
            slot.since = time;
            let deck = slot.deck;
            self.send(deck, At::Now, DeckCmd::Start { ramp: true });
        }
    }

    /// Takes a track off its deck, with a short fade when it sounds.
    pub(super) fn drop_sound(&mut self, sound: Sound) {
        if let Sound::On(slot) = sound {
            self.drop_slot(slot);
        }
    }

    pub(super) fn drop_slot(&mut self, slot: Slot) {
        self.send(slot.deck, At::Now, DeckCmd::Cancel);
        self.send(slot.deck, At::Now, DeckCmd::Stop);
        if let Some(live) = &mut self.live {
            live.free_at[index(slot.deck)] = live.engine.now() + u64::from(slot.rate / 20);
        }
    }

    pub(super) fn silence(&mut self, voice: Voice) {
        self.drop_sound(voice.sound);
    }

    /// See [`Settled`].
    pub(super) fn settled(&self) -> Settled {
        const AHEAD: u64 = 2048;
        let loading = |voice: &Option<Voice>| {
            let sound = voice.as_ref().map(|voice| &voice.sound);
            matches!(sound, Some(Sound::Loading { .. }))
        };
        if self.opening.is_some() || loading(&self.cur) || loading(&self.next) {
            return Settled::No;
        }
        if self.state != PlayState::Playing {
            return Settled::Yes;
        }
        let ready = |voice: &Option<Voice>| {
            let slot = voice.as_ref().and_then(Voice::slot);
            slot.is_none_or(|slot| slot.has(AHEAD))
        };
        let cur = self.cur.as_ref().and_then(Voice::slot);
        if cur.is_some_and(|slot| {
            slot.waiting.is_some() || slot.seeking.is_some() && !slot.has(AHEAD)
        }) {
            return Settled::Silent;
        }
        if ready(&self.cur) && ready(&self.next) {
            Settled::Yes
        } else {
            Settled::No
        }
    }
}
