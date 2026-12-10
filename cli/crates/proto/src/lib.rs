//! tagave daemon socket protocol (JSON lines), version 1.
//!
//! One JSON object per line over the daemon's Unix socket. A client sends a
//! [`Request`] and gets a [`Reply`] with the same `id`. After `subscribe` the
//! connection carries [`Event`]s.
//!
//! [`Command`] and [`EventBody`] are the one list of commands and events, with
//! their data types. `schema.json` is generated from them.
//!
//! **Within version 1 every change is additive.**
//!
//! - New commands, events and fields are allowed. Readers ignore fields and
//!   events they don't know, so no type here denies unknown fields.
//! - A new field needs a default (or is an `Option`), because an older peer
//!   does not send it.
//! - [`ErrorCode`] and [`TrackReason`] are open: an older reader gets `Unknown`
//!   or `Other` for a value it doesn't know, and `schema.json` allows any
//!   string. [`Kind`] and [`PlayState`] are closed: readers and the schema
//!   refuse other values, so a new one needs a new protocol version.
//!
//! Positions and durations are milliseconds. Volume is 0 to 100. Queue indexes
//! start at 0; the numbers people pick from a list (`n`, `pick`) start at 1.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[macro_use]
mod messages;
mod commands;
mod events;
#[cfg(feature = "schema")]
mod schema;
mod views;

pub use commands::*;
pub use events::*;
#[cfg(feature = "schema")]
pub use schema::schema;
pub use views::*;

/// The protocol version this crate speaks, sent as `v` in every [`Request`].
pub const PROTOCOL_VERSION: u32 = 1;

/// One line from a client.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct Request {
    pub v: u32,
    /// Chosen by the client; the reply carries it back.
    pub id: u64,
    /// A [`CommandName`]. A string, so that a newer client's request parses.
    pub cmd: String,
    /// The command's arguments, an object. May be left out when every
    /// argument is optional.
    #[serde(default)]
    pub args: Value,
}

impl Request {
    pub fn new(id: u64, command: &Command) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            id,
            cmd: command.name().as_str().into(),
            args: command.to_value(),
        }
    }
}

/// The daemon's answer to one [`Request`].
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct Reply {
    pub id: u64,
    pub ok: bool,
    /// With `ok: true`, when the command answers with data.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    /// With `ok: false`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ErrorBody>,
}

/// One line of the event stream.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct Event {
    /// An [`EventName`]. A string, so that a newer daemon's event parses.
    pub event: String,
    /// Unix time in milliseconds.
    pub at: i64,
    pub data: Value,
}

impl Event {
    pub fn new(at: i64, body: &EventBody) -> Self {
        Self {
            event: body.name().as_str().into(),
            at,
            data: body.to_value(),
        }
    }
}

/// Why a command failed. Also the data of the `error` event.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ErrorBody {
    pub code: ErrorCode,
    pub message: String,
    /// With `ambiguous`: what the query could mean, best first. To answer,
    /// send the command again with the choice's `kind`, `id` and `title` as
    /// `item`, in place of `kind`, `query`, `pick` and `first`.
    ///
    /// `ambiguous` with no choices is about the device name in `on` or `to`.
    /// Send a device's `id` from `devices.list` instead.
    #[serde(default)]
    pub choices: Vec<Choice>,
}

impl ErrorBody {
    /// An error with no choices.
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            choices: Vec::new(),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[cfg_attr(feature = "schema", schemars(transform = schema::open))]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// The request's `v` is not the daemon's.
    Version,
    /// The query or the device name has several matches; see
    /// [`ErrorBody::choices`].
    Ambiguous,
    NotFound,
    /// The answer to a command that needs the server, `status` included.
    /// Sent to every subscriber as an `error` event when the sign-in ends.
    NotSignedIn,
    /// The server has no player.
    NoPlayer,
    DeviceOffline,
    /// The tagave server failed or did not answer.
    Server,
    /// Something else got in first; nothing was done. On a queue command: the
    /// entries changed since the `revision` sent. Read `queue.list` again.
    Busy,
    /// Unknown command, or arguments that are missing, malformed or out of
    /// range.
    BadArgs,
    /// The audio output failed.
    OutputLost,
    /// The sign-in is in a keychain that is locked or refused access.
    KeychainLocked,
    /// A code newer than this reader. Never sent.
    #[serde(other)]
    #[cfg_attr(feature = "schema", schemars(skip))]
    Unknown,
}

/// The exit code of a client command that failed with `code`.
pub fn exit_code(code: &ErrorCode) -> i32 {
    match code {
        ErrorCode::Ambiguous => 2,
        ErrorCode::NoPlayer => 4,
        ErrorCode::NotSignedIn => 5,
        ErrorCode::DeviceOffline => 6,
        ErrorCode::Version
        | ErrorCode::NotFound
        | ErrorCode::Server
        | ErrorCode::Busy
        | ErrorCode::BadArgs
        | ErrorCode::OutputLost
        | ErrorCode::KeychainLocked
        | ErrorCode::Unknown => 1,
    }
}

/// Refuses a request whose `v` is not [`PROTOCOL_VERSION`].
pub fn check_version(v: u32) -> Result<(), ErrorCode> {
    if v == PROTOCOL_VERSION {
        Ok(())
    } else {
        Err(ErrorCode::Version)
    }
}

impl Command {
    /// The command in `request`. Fails with `version`, or with `bad_args` for
    /// an unknown command or arguments that don't fit.
    pub fn from_request(request: &Request) -> Result<Self, ErrorBody> {
        check_version(request.v).map_err(|code| {
            let message = format!("protocol version: {PROTOCOL_VERSION}, got {}", request.v);
            ErrorBody::new(code, message)
        })?;
        let bad = |why: &dyn std::fmt::Display| {
            ErrorBody::new(ErrorCode::BadArgs, format!("{}: {why}", request.cmd))
        };
        let name = CommandName::parse(&request.cmd).ok_or_else(|| bad(&"unknown command"))?;
        // serde would also read a struct from an array, by position.
        let args = match &request.args {
            Value::Null => Value::Object(Map::new()),
            Value::Object(_) => request.args.clone(),
            _ => return Err(bad(&"args must be an object")),
        };
        let command = Self::from_value(name, args).map_err(|e| bad(&e))?;
        command.check().map_err(|why| bad(&why))?;
        Ok(command)
    }
}

impl EventBody {
    /// The data of `event`, or `None` for an event newer than this reader.
    pub fn from_event(event: &Event) -> Result<Option<Self>, serde_json::Error> {
        EventName::parse(&event.event)
            .map(|name| Self::from_value(name, event.data.clone()))
            .transpose()
    }
}
