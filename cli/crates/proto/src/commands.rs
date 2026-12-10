//! Commands and their arguments.

use serde::{Deserialize, Deserializer, Serialize, de::Error};

use crate::{Choice, EventName, Kind, percent};

messages! {
    /// The `cmd` of a [`Request`](crate::Request).
    names CommandName;
    /// A command with its arguments. Without `on`, the playback commands act
    /// on whichever device plays.
    bodies Command as "args";

    "login.check" => LoginCheck(LoginCheckArgs),
    "status" => Status(Empty) -> Status,
    "play" => Play(PlayArgs) -> PlayData,
    "pause" => Pause(TargetArgs),
    "toggle" => Toggle(TargetArgs),
    "next" => Next(TargetArgs),
    "previous" => Previous(TargetArgs),
    "seek" => Seek(SeekArgs),
    "volume" => Volume(VolumeArgs),
    "stop" => Stop(TargetArgs),
    "queue.list" => QueueList(Empty) -> QueueData,
    "queue.add" => QueueAdd(QueueAddArgs) -> Queued,
    "queue.next" => QueueNext(QueueAddArgs) -> Queued,
    "queue.remove" => QueueRemove(QueueRemoveArgs),
    "queue.move" => QueueMove(QueueMoveArgs),
    "queue.jump" => QueueJump(QueueJumpArgs),
    "queue.clear" => QueueClear(Empty),
    "resolve" => Resolve(FindArgs) -> ResolveData,
    "search" => Search(FindArgs) -> SearchData,
    "devices.list" => DevicesList(Empty) -> DevicesData,
    "devices.send" => DevicesSend(SendArgs) -> PlayData,
    "devices.here" => DevicesHere(Empty) -> PlayData,
    "config.get" => ConfigGet(ConfigGetArgs) -> ConfigData,
    "config.set" => ConfigSet(ConfigSetArgs),
    "outputs.list" => OutputsList(Empty) -> OutputsData,
    "cover" => Cover(CoverArgs) -> CoverData,
    "quit" => Quit(Empty),
    "subscribe" => Subscribe(SubscribeArgs) -> SubscribeData,
}

/// The most choices a pick list holds, so the highest `pick`.
pub const MAX_CHOICES: u32 = 9;

/// The furthest a seek goes, 24 hours in milliseconds: the server's limit.
pub const MAX_SEEK_MS: u32 = 24 * 3600 * 1000;

/// No arguments, or no event data, yet. An object, so fields can be added.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Default, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct Empty {}

/// Confirms the player has loaded the session the terminal just stored.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct LoginCheckArgs {
    pub fingerprint: [u8; 32],
}

/// Exactly one thing to play, as a [`Choice`] showed it.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ItemRef {
    pub kind: Kind,
    /// May be null only for an artist (one known only from tags). The artist
    /// is then the one whose name is exactly `title`.
    pub id: Option<String>,
    pub title: String,
}

impl From<&Choice> for ItemRef {
    fn from(choice: &Choice) -> Self {
        Self {
            kind: choice.kind,
            id: choice.id.clone(),
            title: choice.title.clone(),
        }
    }
}

/// What to play: an `item`, or a loose name in `query`. With neither, resume;
/// then only `on` may be set.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Default, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(default)]
pub struct PlayArgs {
    /// Not together with `kind`, `query`, `pick` or `first`.
    pub item: Option<ItemRef>,
    /// Left out: the best match across albums, artists and playlists.
    pub kind: Option<Kind>,
    /// The words of a loose name.
    #[serde(deserialize_with = "optional_words")]
    pub query: Vec<String>,
    pub shuffle: bool,
    /// The device to play on. Tried in this order: exactly a device's `id`,
    /// its `n` in `devices.list`, `here` (this machine), a loose name. Not
    /// blank. Left out: an item or a query plays on this machine.
    #[serde(deserialize_with = "device")]
    pub on: Option<String>,
    /// Plays this row of what the name matches now. To play a row that was
    /// shown earlier, send it as `item`. Wins over `first`.
    #[serde(deserialize_with = "pick")]
    #[cfg_attr(feature = "schema", schemars(range(min = 1, max = MAX_CHOICES)))]
    pub pick: Option<u32>,
    /// Plays the best match without asking.
    pub first: bool,
}

/// Which device to act on.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Default, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct TargetArgs {
    /// As in [`PlayArgs::on`]. Left out: the device that plays.
    #[serde(default, deserialize_with = "device")]
    pub on: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct SeekArgs {
    pub to: SeekTo,
    /// As in [`TargetArgs::on`].
    #[serde(default, deserialize_with = "device")]
    pub on: Option<String>,
}

/// Milliseconds, at most 24 hours: `{"abs": 90000}` or `{"rel": -10000}`.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum SeekTo {
    /// From the start of the track.
    Abs(
        #[serde(deserialize_with = "seek_abs")]
        #[cfg_attr(feature = "schema", schemars(range(max = MAX_SEEK_MS)))]
        u64,
    ),
    /// From the current position.
    Rel(
        #[serde(deserialize_with = "seek_rel")]
        #[cfg_attr(feature = "schema", schemars(range(min = -i64::from(MAX_SEEK_MS), max = MAX_SEEK_MS)))]
        i64,
    ),
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct VolumeArgs {
    pub to: VolTo,
    /// As in [`TargetArgs::on`].
    #[serde(default, deserialize_with = "device")]
    pub on: Option<String>,
}

/// `{"abs": 70}` or `{"rel": -5}`.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum VolTo {
    /// 0 to 100.
    Abs(
        #[serde(deserialize_with = "percent")]
        #[cfg_attr(feature = "schema", schemars(range(max = 100)))]
        u8,
    ),
    /// Added to the current volume; the result stays within 0 to 100.
    Rel(i8),
}

/// What to add to the queue: an `item`, or a `kind` and a `query`.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Default, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(default)]
pub struct QueueAddArgs {
    /// As in [`PlayArgs::item`].
    pub item: Option<ItemRef>,
    pub kind: Option<Kind>,
    /// The words of a loose name.
    #[serde(deserialize_with = "optional_words")]
    pub query: Vec<String>,
    /// Plays it next instead of last. `queue.next` always does, whatever this
    /// says.
    pub next: bool,
    /// As in [`PlayArgs::pick`].
    #[serde(deserialize_with = "pick")]
    #[cfg_attr(feature = "schema", schemars(range(min = 1, max = MAX_CHOICES)))]
    pub pick: Option<u32>,
    /// As in [`PlayArgs::first`].
    pub first: bool,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct QueueRemoveArgs {
    /// Queue indexes before anything is removed. At least one.
    #[serde(deserialize_with = "non_empty")]
    #[cfg_attr(feature = "schema", schemars(length(min = 1)))]
    pub indexes: Vec<u32>,
    /// The [`QueueData::revision`](crate::QueueData::revision) the indexes
    /// come from. If the entries changed since, nothing is done and the answer
    /// is the error `busy`. Left out: no check.
    pub revision: Option<u64>,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct QueueMoveArgs {
    pub from: u32,
    /// The entry's index after the move.
    pub to: u32,
    /// As in [`QueueRemoveArgs::revision`].
    pub revision: Option<u64>,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct QueueJumpArgs {
    pub index: u32,
    /// As in [`QueueRemoveArgs::revision`].
    pub revision: Option<u64>,
}

/// A loose name to look up, without playing it.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct FindArgs {
    /// Left out: `resolve` looks where `play` does, `search` at every kind.
    pub kind: Option<Kind>,
    #[serde(deserialize_with = "words")]
    #[cfg_attr(feature = "schema", schemars(length(min = 1)))]
    pub query: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct SendArgs {
    /// A device, as in [`PlayArgs::on`].
    #[serde(deserialize_with = "some_device")]
    pub to: String,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ConfigGetArgs {
    /// A dotted key: `name`, `crossfade`, `theme.accent`.
    pub key: String,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ConfigSetArgs {
    pub key: String,
    /// As typed on the command line.
    pub value: String,
}

/// The cover of a track in the queue, or of the one that plays.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct CoverArgs {
    /// A [`TrackView::id`](crate::TrackView::id).
    pub track: String,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct SubscribeArgs {
    /// [`EventName`]s, at least one that this daemon has. Names it does not
    /// have are skipped; the reply lists the others.
    ///
    /// When the daemon is signed out, every subscriber gets the `error` event
    /// `not_signed_in`, whether or not it asked for `error`. One that
    /// subscribes while the daemon is already signed out gets it right after
    /// the reply.
    #[cfg_attr(feature = "schema", schemars(length(min = 1)))]
    pub events: Vec<String>,
}

impl SubscribeArgs {
    pub fn new(events: &[EventName]) -> Self {
        Self {
            events: names(events),
        }
    }

    /// The events asked for that this daemon has, each once.
    pub fn accepted(&self) -> Vec<EventName> {
        let asked = |name: &EventName| self.events.iter().any(|event| event == name.as_str());
        EventName::ALL.iter().copied().filter(asked).collect()
    }
}

/// The events this connection now gets.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct SubscribeData {
    pub events: Vec<String>,
}

impl SubscribeData {
    pub fn new(accepted: &[EventName]) -> Self {
        Self {
            events: names(accepted),
        }
    }
}

fn names(events: &[EventName]) -> Vec<String> {
    events.iter().map(|name| name.as_str().into()).collect()
}

impl Command {
    /// The rules that span several arguments.
    pub(crate) fn check(&self) -> Result<(), &'static str> {
        match self {
            Self::Play(args) => {
                let named = args.kind.is_some() || args.pick.is_some() || args.first;
                match &args.item {
                    Some(item) => check_item(item, named || !args.query.is_empty()),
                    None if args.query.is_empty() && (named || args.shuffle) => {
                        Err("needs an item or a query")
                    }
                    None => Ok(()),
                }
            }
            Self::QueueAdd(args) | Self::QueueNext(args) => {
                let named = args.kind.is_some() || args.pick.is_some() || args.first;
                match &args.item {
                    Some(item) => check_item(item, named || !args.query.is_empty()),
                    None if args.kind.is_none() || args.query.is_empty() => {
                        Err("needs an item, or a kind and a query")
                    }
                    None => Ok(()),
                }
            }
            Self::Subscribe(args) if args.accepted().is_empty() => Err("events: none known"),
            _ => Ok(()),
        }
    }
}

/// `named`: the arguments of a loose name are there too.
fn check_item(item: &ItemRef, named: bool) -> Result<(), &'static str> {
    if named {
        return Err("item: not together with kind, query, pick or first");
    }
    match &item.id {
        Some(id) if id.trim().is_empty() => Err("item: blank id"),
        None if item.kind != Kind::Artist => Err("item: only an artist may have no id"),
        None if item.title.trim().is_empty() => Err("item: blank title"),
        _ => Ok(()),
    }
}

fn non_empty<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Vec<T>, D::Error> {
    let items = Vec::deserialize(d)?;
    if items.is_empty() {
        return Err(D::Error::custom("empty list"));
    }
    Ok(items)
}

/// Words that hold more than blanks.
fn words<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    let words = Vec::<String>::deserialize(d)?;
    if words.iter().all(|word| word.trim().is_empty()) {
        return Err(D::Error::custom("query: empty"));
    }
    Ok(words)
}

/// Like [`words`], or no words at all. `[""]` (an unset shell variable) is
/// refused rather than read as none.
fn optional_words<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    let words = Vec::<String>::deserialize(d)?;
    if !words.is_empty() && words.iter().all(|word| word.trim().is_empty()) {
        return Err(D::Error::custom("query: empty"));
    }
    Ok(words)
}

fn pick<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u32>, D::Error> {
    let pick = Option::<u32>::deserialize(d)?;
    match pick {
        Some(n) if !(1..=MAX_CHOICES).contains(&n) => Err(D::Error::custom(format!(
            "pick: 1 to {MAX_CHOICES}, got {n}"
        ))),
        _ => Ok(pick),
    }
}

fn device<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    let device = Option::<String>::deserialize(d)?;
    match device {
        Some(name) if name.trim().is_empty() => Err(D::Error::custom("device: blank")),
        _ => Ok(device),
    }
}

fn some_device<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    device(d)?.ok_or_else(|| D::Error::custom("device: missing"))
}

fn seek_abs<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    let ms = u64::deserialize(d)?;
    if ms > u64::from(MAX_SEEK_MS) {
        return Err(D::Error::custom(format!(
            "seek: 0 to {MAX_SEEK_MS} ms, got {ms}"
        )));
    }
    Ok(ms)
}

fn seek_rel<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
    let ms = i64::deserialize(d)?;
    if ms.unsigned_abs() > u64::from(MAX_SEEK_MS) {
        return Err(D::Error::custom(format!(
            "seek: at most {MAX_SEEK_MS} ms either way, got {ms}"
        )));
    }
    Ok(ms)
}
