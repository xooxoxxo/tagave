//! The parts of `@tagave/shared` the CLI uses, in the CLI's units.
//!
//! Fields the CLI has no use for are left out; new ones are ignored. Values
//! the server may add to later keep the string they came with (`Other`).

use serde::{Deserialize, Serialize};

/// Entries in one queue write, handoff or [`Client::tracks`](crate::Client::tracks) request.
pub const QUEUE_MAX_ITEMS: usize = 2000;
/// The longest device name the server takes, in UTF-16 units.
pub const DEVICE_NAME_MAX: usize = 60;

/// The signed-in person (`GET /auth/me`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Me {
    pub id: String,
    pub email: String,
    pub display_name: String,
    pub role: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Library {
    pub id: String,
    pub name: String,
    /// `music` or `books`; music when absent.
    #[serde(default = "music")]
    pub app: String,
}

fn music() -> String {
    "music".into()
}

/// `GET /capabilities`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub player: PlayerCapability,
    #[serde(default)]
    pub sonic_similarity: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct PlayerCapability {
    pub installed: bool,
    pub backend: Option<String>,
    pub version: Option<String>,
    pub reachable: bool,
    /// Why it is not reachable.
    pub error: Option<String>,
}

/// Narrows a search to one kind (up to 24 rows instead of 8 of each).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchKind {
    Albums,
    Artists,
    Tracks,
}

impl SearchKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Albums => "albums",
            Self::Artists => "artists",
            Self::Tracks => "tracks",
        }
    }
}

/// Rows by match tier: `rank` 0 is exact, 6 is fuzzy only.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct SearchResults {
    pub albums: Vec<AlbumHit>,
    pub artists: Vec<ArtistHit>,
    pub tracks: Vec<TrackHit>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumHit {
    pub id: String,
    pub title: Option<String>,
    pub artist: Option<String>,
    pub year: Option<i32>,
    pub track_count: Option<u32>,
    /// The better of the title's tier and the artist's plus one.
    pub rank: u8,
    /// The title's own tier.
    pub title_rank: u8,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtistHit {
    /// `None` for an artist known only from tags: use [`ArtistRef::Name`].
    pub id: Option<String>,
    pub name: String,
    pub album_count: u32,
    pub rank: u8,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackHit {
    pub id: String,
    pub title: Option<String>,
    pub album_id: String,
    pub album_title: Option<String>,
    pub artist: Option<String>,
    pub rank: u8,
}

/// Whose albums [`Client::artist_queue`](crate::Client::artist_queue) takes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ArtistRef {
    /// Every album that credits this artist.
    Id(String),
    /// Albums tagged with this name.
    Name(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistSummary {
    pub id: String,
    pub name: String,
    pub tracks: u32,
    pub duration_ms: u64,
    /// The person owns it (false: they collaborate on it).
    pub mine: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Playlist {
    #[serde(flatten)]
    pub summary: PlaylistSummary,
    pub items: Vec<PlaylistItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistItem {
    pub id: String,
    /// `None`: the track is not in the library.
    pub local_track_id: Option<String>,
    pub album_id: Option<String>,
    pub title: String,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Credit {
    pub id: String,
    pub name: String,
}

/// A track as the queue plays it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueTrack {
    #[serde(flatten)]
    pub track: PlayerTrack,
    pub album_id: String,
    /// A path on the server, for [`Client::artwork`](crate::Client::artwork).
    pub cover_url: Option<String>,
    #[serde(default)]
    pub artists: Vec<Credit>,
    pub year: Option<i32>,
}

/// The fields a track has in every queue answer.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerTrack {
    pub local_track_id: String,
    pub disc_no: u32,
    pub track_no: Option<u32>,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_artist: String,
    pub duration_ms: Option<u64>,
    pub container: Option<String>,
    pub codec: Option<String>,
    pub lossless: Option<bool>,
    pub mime: Option<String>,
    pub available: bool,
    /// Why it is not available.
    pub reason: Option<UnplayableReason>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UnplayableReason {
    /// The player server has not seen the file yet.
    NotScanned,
    NoFile,
    /// A track inside a CUE image.
    Cue,
    /// Its music folder is offline.
    Offline,
    #[serde(untagged)]
    Other(String),
}

/// `GET /player/albums/:id/queue`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AlbumQueue {
    album_id: String,
    cover_url: Option<String>,
    #[serde(default)]
    artists: Vec<Credit>,
    year: Option<i32>,
    tracks: Vec<PlayerTrack>,
}

impl From<AlbumQueue> for QueueResult {
    fn from(album: AlbumQueue) -> Self {
        let tracks = album.tracks.into_iter().map(|track| QueueTrack {
            track,
            album_id: album.album_id.clone(),
            cover_url: album.cover_url.clone(),
            artists: album.artists.clone(),
            year: album.year,
        });
        Self {
            tracks: tracks.collect(),
            total_matching_albums: 1,
            truncated: false,
        }
    }
}

/// Tracks to queue, unavailable ones included.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueResult {
    pub tracks: Vec<QueueTrack>,
    pub total_matching_albums: u32,
    /// The server's 300-track cap cut the list.
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Origin {
    /// Added by hand.
    Queued,
    /// Part of the album or playlist that was started.
    Context,
    #[serde(untagged)]
    Other(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueueItem {
    /// The track's `local_track_id`.
    pub id: String,
    pub origin: Origin,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueueContext {
    pub kind: ContextKind,
    /// 1 to 64 characters.
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContextKind {
    Album,
    Playlist,
    Artist,
    View,
    #[serde(untagged)]
    Other(String),
}

/// `GET /me/player/queue`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueState {
    pub items: Vec<QueueEntry>,
    pub context: Option<QueueContext>,
    /// The entry that plays, -1 for none.
    pub index: i32,
    pub position_ms: u64,
    /// The device that plays.
    pub device_id: Option<String>,
    /// 0 when there is no queue.
    pub revision: u64,
    #[serde(default)]
    pub(crate) updated_at: Option<String>,
    /// How long ago it was last written when the server answered, up to a
    /// second too little. Both times are the server's.
    #[serde(skip)]
    pub age_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct QueueEntry {
    #[serde(flatten)]
    pub track: QueueTrack,
    pub origin: Origin,
}

/// `PUT /me/player/queue`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueWrite {
    pub items: Vec<QueueItem>,
    pub context: Option<QueueContext>,
    pub index: i32,
    pub position_ms: u64,
    pub device_id: String,
    pub mode: WriteMode,
    /// The revision this write starts from.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WriteMode {
    /// `device_id` plays from now on.
    Play,
    /// The device that plays saves its place or its own edit.
    Save,
    /// Another device changes the queue; the device that plays stays.
    Edit,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct QueueWritten {
    pub revision: u64,
}

/// `POST /me/player/handoff`: `device_id` plays these items.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Handoff {
    pub device_id: String,
    pub items: Vec<QueueItem>,
    pub context: Option<QueueContext>,
    pub index: u32,
    pub position_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceKind {
    Browser,
    Terminal,
    #[serde(untagged)]
    Other(String),
}

/// A device's state: this one's heartbeat, and what the others report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceState {
    /// 8 to 64 letters, digits or dashes.
    pub device_id: String,
    /// Up to [`DEVICE_NAME_MAX`] long.
    pub name: String,
    pub track: Option<TrackSummary>,
    /// The queue entry it plays, -1 for none.
    pub index: i32,
    pub position_ms: u64,
    pub playing: bool,
    /// A browser that waits for a tap before it plays.
    pub blocked: bool,
    /// 0 to 100.
    #[serde(with = "percent")]
    pub volume: u8,
    pub hidden: bool,
    pub casting: Option<String>,
    pub kind: DeviceKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackSummary {
    pub local_track_id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_id: Option<String>,
    pub cover_url: Option<String>,
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceView {
    #[serde(flatten)]
    pub state: DeviceState,
    pub online: bool,
    /// How old `state` was when the event was sent.
    pub age_ms: u64,
}

/// `POST /me/player/command`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlayerCommand {
    /// The device that should act.
    pub device_id: String,
    pub action: CommandAction,
    /// The device that sends it.
    pub from: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandAction {
    Play,
    Pause,
    Next,
    Previous,
    Seek {
        position_ms: u64,
    },
    /// 0 to 100.
    Volume(u8),
    /// Play this queue entry.
    Index(u32),
    /// Take the queue over at this entry and place, and play.
    Transfer {
        index: u32,
        position_ms: u64,
    },
}

/// What the event stream brings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlayerEvent {
    /// Connected, the first time or again: send this device's state and read
    /// the queue.
    Hello,
    Devices(DevicesEvent),
    Queue(QueueEvent),
    Command(CommandEvent),
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct DevicesEvent {
    pub devices: Vec<DeviceView>,
    pub active: Option<ActiveDevice>,
}

/// The device that plays the queue, and the revision that made it so.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveDevice {
    pub device_id: String,
    pub revision: u64,
}

/// The queue was written, or cleared (`revision` 0).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueEvent {
    pub device_id: Option<String>,
    pub revision: u64,
    pub mode: QueueChange,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueChange {
    Play,
    Save,
    Edit,
    Clear,
    #[serde(untagged)]
    Other(String),
}

/// A command for the device `to`; the others ignore it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandEvent {
    pub to: String,
    pub from: Option<String>,
    pub action: CommandAction,
    /// On a handoff's transfer: the queue revision it wrote. Ignore the
    /// transfer once another device plays a newer one.
    pub revision: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PlayEventKind {
    NowPlaying,
    Completed,
    Skipped,
}

/// `POST /player/events`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayEvent {
    pub kind: PlayEventKind,
    pub local_track_id: String,
    /// A UUID per queue started.
    pub queue_id: String,
    /// How much was heard; seeks do not count.
    pub played_ms: u64,
    pub position_ms: u64,
    /// ISO 8601, when it is sent later than it happened.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
}

/// The DJ module's measurements; `None` until a track is analysed.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DjTrack {
    pub local_track_id: String,
    pub bpm: Option<f64>,
    pub first_beat_ms: Option<f64>,
    pub trim_start_ms: Option<f64>,
    pub trim_end_ms: Option<f64>,
    pub lufs_integrated: Option<f64>,
    pub true_peak_dbtp: Option<f64>,
    pub camelot_key: Option<String>,
    /// The fields above may still fill in.
    pub analysis_pending: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamFormat {
    /// The file as it is; takes byte ranges.
    Original,
    /// Transcoded, at 96, 128, 160, 192, 256 or 320 kbps. Takes no ranges.
    Opus { max_kbps: u16 },
}

/// `POST /me/player/command` as sent.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CommandBody<'a> {
    device_id: &'a str,
    action: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    index: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    from: Option<&'a str>,
}

impl<'a> From<&'a PlayerCommand> for CommandBody<'a> {
    fn from(c: &'a PlayerCommand) -> Self {
        let (action, value, index) = match c.action {
            CommandAction::Play => ("play", None, None),
            CommandAction::Pause => ("pause", None, None),
            CommandAction::Next => ("next", None, None),
            CommandAction::Previous => ("previous", None, None),
            CommandAction::Seek { position_ms } => ("seek", Some(seconds(position_ms)), None),
            CommandAction::Volume(volume) => ("volume", Some(percent::to_unit(volume)), None),
            CommandAction::Index(index) => ("index", None, Some(index)),
            CommandAction::Transfer { index, position_ms } => {
                ("transfer", Some(seconds(position_ms)), Some(index))
            }
        };
        Self {
            device_id: &c.device_id,
            action,
            value,
            index,
            from: c.from.as_deref(),
        }
    }
}

/// The `command` event as received.
#[derive(Deserialize)]
pub(crate) struct CommandWire {
    to: String,
    from: Option<String>,
    action: String,
    value: Option<f64>,
    index: Option<u32>,
    revision: Option<u64>,
}

impl CommandWire {
    /// `None` for an action this version does not know, or one without its value.
    pub(crate) fn into_event(self) -> Option<CommandEvent> {
        let action = match self.action.as_str() {
            "play" => CommandAction::Play,
            "pause" => CommandAction::Pause,
            "next" => CommandAction::Next,
            "previous" => CommandAction::Previous,
            "seek" => CommandAction::Seek {
                position_ms: millis(self.value?),
            },
            "volume" => CommandAction::Volume(percent::from_unit(self.value?)),
            "index" => CommandAction::Index(self.index?),
            "transfer" => CommandAction::Transfer {
                index: self.index.unwrap_or(0),
                position_ms: millis(self.value.unwrap_or(0.0)),
            },
            _ => return None,
        };
        Some(CommandEvent {
            to: self.to,
            from: self.from,
            action,
            revision: self.revision,
        })
    }
}

fn seconds(ms: u64) -> f64 {
    ms as f64 / 1000.0
}

/// Negative and not-a-number become 0.
fn millis(seconds: f64) -> u64 {
    (seconds * 1000.0).round() as u64
}

/// Volume: 0 to 100 here, 0 to 1 on the server.
mod percent {
    use serde::{Deserialize, Deserializer, Serializer};

    pub(super) fn to_unit(volume: u8) -> f64 {
        f64::from(volume.min(100)) / 100.0
    }

    pub(super) fn from_unit(volume: f64) -> u8 {
        (volume * 100.0).round().clamp(0.0, 100.0) as u8
    }

    pub(super) fn serialize<S: Serializer>(volume: &u8, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_f64(to_unit(*volume))
    }

    pub(super) fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<u8, D::Error> {
        f64::deserialize(d).map(from_unit)
    }
}
