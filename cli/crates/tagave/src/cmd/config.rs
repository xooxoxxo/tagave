//! `config` and `outputs`.

use tagave::out::{self, Failure, Row};
use tagave_proto::{Command, ConfigData, ConfigGetArgs, ConfigSetArgs, Empty, OutputsData};

/// Prints nothing for a setting that is not set.
pub fn get(key: String, json: bool) -> Result<(), Failure> {
    let command = Command::ConfigGet(ConfigGetArgs { key });
    super::show(&command, json, |data: ConfigData| {
        data.value.iter().map(|value| out::clean(value)).collect()
    })
}

pub fn set(key: String, value: String) -> Result<(), Failure> {
    super::call(&Command::ConfigSet(ConfigSetArgs { key, value }))?;
    Ok(())
}

pub fn outputs(json: bool) -> Result<(), Failure> {
    let command = Command::OutputsList(Empty {});
    super::show(&command, json, |data: OutputsData| {
        let row = |name: &String, note: &str| Row {
            marked: data.active.as_ref() == Some(name),
            n: None,
            cells: vec![name.clone(), note.into()],
        };
        let found = data.outputs.iter().map(|output| row(&output.name, ""));
        let missing = data.missing.iter().map(|name| row(name, "not found"));
        let rows: Vec<_> = found.chain(missing).collect();
        out::table(&rows, out::width())
    })
}
