//! The commands: each asks the daemon and prints its answer.

pub mod config;
pub mod control;
pub mod devices;
pub mod events;
pub mod login;
pub mod play;
pub mod queue;
pub mod search;
pub mod service;

use serde::de::DeserializeOwned;
use serde_json::Value;
use tagave::client::Client;
use tagave::out::{self, Failure};
use tagave_proto::Command;

fn call(command: &Command) -> Result<Value, Failure> {
    Ok(Client::connect()?.call(command)?)
}

fn read<T: DeserializeOwned>(data: Value) -> Result<T, Failure> {
    serde_json::from_value(data).map_err(|err| Failure::new(format!("The player's answer: {err}")))
}

/// Prints what `command` answers: its data, or the lines `text` makes of it.
fn show<T: DeserializeOwned>(
    command: &Command,
    json: bool,
    text: impl FnOnce(T) -> Vec<String>,
) -> Result<(), Failure> {
    let data = call(command)?;
    if json {
        out::line(out::json(&data));
    } else {
        text(read(data)?).iter().for_each(out::line);
    }
    Ok(())
}
