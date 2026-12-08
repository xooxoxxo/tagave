//! `play`, and the question which one was meant.

use std::io::{self, IsTerminal};

use serde_json::Value;
use tagave::client::Client;
use tagave::out::{self, Failure};
use tagave::pick::pick;
use tagave_proto::{Command, ErrorCode, ItemRef, Kind, PlayArgs, PlayData, Queued};

use crate::Which;

pub fn play(
    mut name: Vec<String>,
    shuffle: bool,
    on: Option<String>,
    which: &Which,
) -> Result<(), Failure> {
    let kind = match name.first().map(String::as_str) {
        Some("album") => Some(Kind::Album),
        Some("artist") => Some(Kind::Artist),
        Some("playlist") => Some(Kind::Playlist),
        Some("track") => Some(Kind::Track),
        _ => None,
    };
    if kind.is_some() {
        let kind = name.remove(0);
        if name.is_empty() {
            return Err(Failure::new(format!("{kind}: name missing")));
        }
    }
    let named = Command::Play(PlayArgs {
        item: None,
        kind,
        query: name,
        shuffle,
        on: on.clone(),
        pick: which.pick,
        first: which.first,
    });
    let data = choose(&named, |item| {
        Command::Play(PlayArgs {
            item: Some(item),
            shuffle,
            on,
            ..PlayArgs::default()
        })
    })?;
    played(data)
}

/// Runs `named`. When the name means several things, asks which one and runs
/// `exact` with it.
pub fn choose(named: &Command, exact: impl FnOnce(ItemRef) -> Command) -> Result<Value, Failure> {
    let choices = match Client::connect()?.call(named) {
        // without choices it is about the device
        Err(err) if err.code == ErrorCode::Ambiguous && !err.choices.is_empty() => err.choices,
        answer => return Ok(answer?),
    };
    let tty = io::stdin().is_terminal() && io::stderr().is_terminal();
    let picked = pick(&choices, tty).map_err(|err| Failure {
        code: err.exit_code(),
        text: err.to_string(),
    })?;
    match choices.iter().find(|choice| Some(choice.n) == picked) {
        Some(choice) => super::call(&exact(choice.into())),
        None => Err(Failure::new("")),
    }
}

/// Says what the person would not expect of music that went somewhere.
pub fn played(data: Value) -> Result<(), Failure> {
    let data: PlayData = super::read(data)?;
    if let Some(queued) = data.queued {
        cut(queued);
    }
    if data.waiting_for_tap {
        let device = out::clean(&data.device.name);
        out::line(format!("{device}: waiting for a tap"));
    }
    Ok(())
}

/// Says so when the queue did not take everything.
pub fn cut(queued: Queued) {
    let tracks = queued.tracks;
    match queued.total {
        _ if !queued.truncated => {}
        Some(total) => out::line(format!("Queued {tracks} of {total} tracks")),
        None => out::line(format!("Queued {tracks} tracks, limit reached")),
    }
}
