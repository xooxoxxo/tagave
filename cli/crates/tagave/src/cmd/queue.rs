//! `queue`. Its numbers start at 1, the protocol's indexes at 0.

use tagave::client::Client;
use tagave::out::{self, Failure, Row};
use tagave_proto::{
    Command, Empty, ErrorCode, QueueAddArgs, QueueData, QueueJumpArgs, QueueMoveArgs,
    QueueRemoveArgs,
};

use super::play::{choose, cut};
use crate::{Added, QueueCmd};

pub fn list(json: bool) -> Result<(), Failure> {
    super::show(&Command::QueueList(Empty {}), json, |queue: QueueData| {
        if queue.items.is_empty() {
            out::note("Queue empty");
        }
        let rows = (0..).zip(&queue.items).map(|(index, track)| Row {
            marked: i64::from(index) == i64::from(queue.index),
            n: Some(index + 1),
            cells: vec![
                track.title.clone(),
                track.artist.clone(),
                track.duration_ms.map(out::clock).unwrap_or_default(),
            ],
        });
        out::table(&rows.collect::<Vec<_>>(), out::width())
    })
}

pub fn edit(edit: QueueCmd) -> Result<(), Failure> {
    let revision = None;
    let command = match edit {
        QueueCmd::Add(added) => return add(added, Command::QueueAdd),
        QueueCmd::Next(added) => return add(added, Command::QueueNext),
        QueueCmd::Rm { n } => Command::QueueRemove(QueueRemoveArgs {
            indexes: n.iter().map(|n| n - 1).collect(),
            revision,
        }),
        QueueCmd::Mv { n, to } => Command::QueueMove(QueueMoveArgs {
            from: n - 1,
            to: to - 1,
            revision,
        }),
        QueueCmd::Jump { n } => Command::QueueJump(QueueJumpArgs {
            index: n - 1,
            revision,
        }),
        QueueCmd::Clear => Command::QueueClear(Empty {}),
    };
    match Client::connect()?.call(&command) {
        // the daemon's message counts from 0
        Err(err) if err.code == ErrorCode::BadArgs => {
            Err(Failure::new("No such number in the queue"))
        }
        Err(err) => Err(err.into()),
        Ok(_) => Ok(()),
    }
}

fn add(added: Added, command: fn(QueueAddArgs) -> Command) -> Result<(), Failure> {
    let named = command(QueueAddArgs {
        kind: Some(added.kind.into()),
        query: added.name,
        pick: added.which.pick,
        first: added.which.first,
        ..QueueAddArgs::default()
    });
    let data = choose(&named, |item| {
        command(QueueAddArgs {
            item: Some(item),
            ..QueueAddArgs::default()
        })
    })?;
    if !data.is_null() {
        cut(&super::read(data)?);
    }
    Ok(())
}
