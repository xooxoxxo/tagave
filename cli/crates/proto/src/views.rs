//! What replies and events show.

use serde::{Deserialize, Deserializer, Serialize, de::Error};

/// A kind of thing that can be played.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Hash, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Album,
    Artist,
    Playlist,
    Track,
}

/// One row of a pick list or of search results.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct Choice {
    /// The row's number, from 1. The exact reference is `kind`,
    /// `id` and `title`, sent as `item`.
    pub n: u32,
    pub kind: Kind,
    /// `None` for an artist known only from tags.
    pub id: Option<String>,
    pub title: String,
    /// The second column: an album's or a track's artist.
    pub sub: String,
    pub year: Option<i32>,
}

/// What plays, and where. The answer to `status` and the data of `state`.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct Status {
    pub state: PlayState,
    pub position_ms: u64,
    /// 0 to 100.
    #[serde(deserialize_with = "percent")]
    #[cfg_attr(feature = "schema", schemars(range(max = 100)))]
    pub volume: u8,
    pub track: Option<TrackView>,
    /// The queue index of `track`, -1 for none.
    pub index: i32,
    /// The device that plays; this one when none does.
    pub device: DeviceRef,
    /// `device` is this daemon.
    pub here: bool,
    /// What the music waits for, as a label: it is `playing`, and silent.
    /// Left out while it is heard. A `state` event tells when it changes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum PlayState {
    Playing,
    Paused,
    Stopped,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct TrackView {
    /// The server's `localTrackId`.
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub year: Option<i32>,
    pub track_no: Option<u32>,
    pub duration_ms: Option<u64>,
    /// A path on the tagave server, resolved against its URL and fetched with
    /// the same sign-in: `/api/v1/images/album/<id>`.
    pub cover_url: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct DeviceRef {
    pub id: String,
    pub name: String,
}

/// One of the person's devices.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct DeviceView {
    /// Its number in the list, from 1. `on` and `to` take it, but the numbers
    /// change as devices come and go.
    pub n: u32,
    /// `on` and `to` take it as the exact reference.
    pub id: String,
    pub name: String,
    pub online: bool,
    pub playing: bool,
    /// It waits for a tap before it can play.
    pub blocked: bool,
    /// It is this daemon.
    pub here: bool,
}

/// Where the music went.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct PlayData {
    pub device: DeviceRef,
    /// `device` is a browser that needs a tap before it plays.
    pub waiting_for_tap: bool,
    /// What a `play` with a query put in the queue.
    pub queued: Option<Queued>,
}

/// How much was put in the queue.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct Queued {
    pub tracks: u32,
    /// How many tracks there are in all, when known.
    pub total: Option<u32>,
    /// The server's cap left some out.
    pub truncated: bool,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct QueueData {
    /// Changes when the entries or their order change, not when playback
    /// moves on. 0 when there is no queue. The `revision` of `queue.remove`,
    /// `queue.move` and `queue.jump`.
    pub revision: u64,
    /// The entry that plays, -1 for none.
    pub index: i32,
    pub items: Vec<TrackView>,
}

/// What `play` would do with a name.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ResolveData {
    /// It would play this without asking.
    pub play: Option<Choice>,
    /// It would ask which of these.
    pub choices: Vec<Choice>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct SearchData {
    pub results: Vec<Choice>,
}

/// The answer to `devices.list` and the data of `devices`.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct DevicesData {
    pub devices: Vec<DeviceView>,
    /// Why the server cannot be reached now: the devices are from before.
    /// Left out while it answers. An event tells when it changes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub away: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ConfigData {
    pub key: String,
    /// `None` when not set.
    pub value: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct CoverData {
    /// A JPEG file on this machine, as the server sent it: decode it with
    /// limits. It is in the daemon's cache and may go at any time. `None` when
    /// there is no cover.
    pub path: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct OutputsData {
    pub outputs: Vec<OutputView>,
    /// The output that is open now. `None` while nothing plays.
    #[serde(default)]
    pub active: Option<String>,
    /// The configured output, when it was not found and `active`, the
    /// system's default, plays instead.
    #[serde(default)]
    pub missing: Option<String>,
}

/// An audio output of the daemon's machine.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct OutputView {
    /// What the config key `output` takes.
    pub name: String,
}

pub(crate) fn percent<'de, D: Deserializer<'de>>(d: D) -> Result<u8, D::Error> {
    let volume = u8::deserialize(d)?;
    if volume > 100 {
        return Err(D::Error::custom(format!("volume: 0 to 100, got {volume}")));
    }
    Ok(volume)
}
