//! Commands and their arguments.

use serde::{Deserialize, Deserializer, Serialize, de::Error};

use crate::{EventName, Kind, percent};

messages! {
    /// The `cmd` of a [`Request`](crate::Request).
    names CommandName;
    /// A command with its arguments. Without `on`, the playback commands act
    /// on whichever device plays.
    bodies Command as "args";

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
    "quit" => Quit(Empty),
    "subscribe" => Subscribe(SubscribeArgs),
}

/// The most choices a pick list holds, so the highest `pick`.
pub const MAX_CHOICES: u32 = 9;

/// No arguments, or no event data, yet. An object, so fields can be added.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Default, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct Empty {}

/// What to play. With no `query`: resume.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Default, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(default)]
pub struct PlayArgs {
    /// Left out: the best match across albums, artists and playlists.
    pub kind: Option<Kind>,
    /// The words of a loose name.
    #[serde(deserialize_with = "optional_words")]
    pub query: Vec<String>,
    pub shuffle: bool,
    /// The device to play on: a loose name, its `n` in `devices.list`, or
    /// `here`. Left out: a query plays on this machine.
    pub on: Option<String>,
    /// Plays this choice of an ambiguous name. Wins over `first`.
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
    pub on: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct SeekArgs {
    pub to: SeekTo,
    /// As in [`TargetArgs::on`].
    pub on: Option<String>,
}

/// Milliseconds: `{"abs": 90000}` or `{"rel": -10000}`.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum SeekTo {
    /// From the start of the track.
    Abs(u64),
    /// From the current position.
    Rel(i64),
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct VolumeArgs {
    pub to: VolTo,
    /// As in [`TargetArgs::on`].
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

/// What to add to the queue.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct QueueAddArgs {
    pub kind: Kind,
    /// The words of a loose name.
    #[serde(deserialize_with = "words")]
    #[cfg_attr(feature = "schema", schemars(length(min = 1)))]
    pub query: Vec<String>,
    /// Plays it next instead of last. `queue.next` always does, whatever this
    /// says.
    #[serde(default)]
    pub next: bool,
    /// As in [`PlayArgs::pick`].
    #[serde(default, deserialize_with = "pick")]
    #[cfg_attr(feature = "schema", schemars(range(min = 1, max = MAX_CHOICES)))]
    pub pick: Option<u32>,
    /// As in [`PlayArgs::first`].
    #[serde(default)]
    pub first: bool,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct QueueRemoveArgs {
    /// Queue indexes before anything is removed. At least one.
    #[serde(deserialize_with = "non_empty")]
    #[cfg_attr(feature = "schema", schemars(length(min = 1)))]
    pub indexes: Vec<u32>,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct QueueMoveArgs {
    pub from: u32,
    /// The entry's index after the move.
    pub to: u32,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct QueueJumpArgs {
    pub index: u32,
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
    /// As in [`PlayArgs::on`].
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

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct SubscribeArgs {
    /// At least one. An event this daemon does not have is refused.
    #[serde(deserialize_with = "non_empty")]
    #[cfg_attr(feature = "schema", schemars(length(min = 1)))]
    pub events: Vec<EventName>,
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
