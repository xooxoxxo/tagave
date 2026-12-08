//! `devices`, `send` and `here`.

use tagave::out::{self, Failure};
use tagave_proto::{Command, DevicesData, Empty, SendArgs};

use super::play::played;

pub fn list(json: bool) -> Result<(), Failure> {
    let command = Command::DevicesList(Empty {});
    super::show(&command, json, |data: DevicesData| {
        let rows: Vec<_> = data.devices.iter().map(out::device_row).collect();
        out::table(&rows, out::width())
    })
}

pub fn send(to: String) -> Result<(), Failure> {
    played(super::call(&Command::DevicesSend(SendArgs { to }))?)
}

pub fn here() -> Result<(), Failure> {
    played(super::call(&Command::DevicesHere(Empty {}))?)
}
