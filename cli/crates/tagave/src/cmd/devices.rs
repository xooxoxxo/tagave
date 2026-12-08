//! `devices`, `send` and `here`.

use tagave::out::{self, Failure, Row};
use tagave_proto::{Command, DeviceView, DevicesData, Empty, SendArgs};

use super::play::played;

pub fn list(json: bool) -> Result<(), Failure> {
    let command = Command::DevicesList(Empty {});
    super::show(&command, json, |data: DevicesData| {
        let rows: Vec<_> = data.devices.iter().map(row).collect();
        out::table(&rows, out::width())
    })
}

fn row(device: &DeviceView) -> Row {
    let note = if device.here {
        "this terminal"
    } else if !device.online {
        "offline"
    } else if device.blocked {
        "waiting for a tap"
    } else {
        ""
    };
    Row {
        marked: device.playing,
        n: Some(device.n),
        cells: vec![device.name.clone(), note.into()],
    }
}

pub fn send(to: String) -> Result<(), Failure> {
    played(super::call(&Command::DevicesSend(SendArgs { to }))?)
}

pub fn here() -> Result<(), Failure> {
    played(super::call(&Command::DevicesHere(Empty {}))?)
}
