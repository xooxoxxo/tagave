//! Events and their data.

use serde::{Deserialize, Serialize};

use crate::{DevicesData, Empty, ErrorBody, Status, TrackView};

messages! {
    /// The `event` of an [`Event`](crate::Event), and what `subscribe` takes.
    names EventName;
    /// An event's data.
    bodies EventBody as "data";

    "state" => State(Status),
    "track" => Track(TrackEvent),
    "queue" => Queue(QueueEvent),
    "devices" => Devices(DevicesData),
    "underrun" => Underrun(Empty),
    "error" => Error(ErrorBody),
}

/// Another track plays, or none.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct TrackEvent {
    pub track: Option<TrackView>,
    /// Its queue index, -1 for none.
    pub index: i32,
    pub reason: TrackReason,
}

/// Why the track changed.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[cfg_attr(feature = "schema", schemars(transform = crate::schema::open))]
#[serde(rename_all = "snake_case")]
pub enum TrackReason {
    /// Something new was played.
    Play,
    /// The track before it ended.
    Ended,
    Next,
    Previous,
    /// `queue.jump`.
    Jump,
    /// Playback moved to another device.
    Transfer,
    /// Anything else, a reason newer than this reader included.
    #[serde(other)]
    Other,
}

/// The queue's entries changed; `queue.list` has them.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct QueueEvent {
    /// As in [`QueueData::revision`](crate::QueueData::revision).
    pub revision: u64,
}
