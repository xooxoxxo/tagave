//! Runs one command. What needs the server happens here, in the client's own
//! task; the player thread only gets the result.
//!
//! C8 turns words into an [`ItemRef`] where [`Dispatcher::find`] refuses them.
//! C7 takes over where [`elsewhere`] refuses `on`, and `devices.*`.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use tagave_proto::{
    Command, ConfigData, ErrorBody, ErrorCode, ItemRef, PlayArgs, PlayData, QueueAddArgs, Queued,
};
use tokio::sync::{Notify, oneshot};

use crate::SharedConfig;
use crate::hub::Hub;
use crate::items::{self, Found};
use crate::player::{Added, Answer, Ask, Msg, PlayerTx};
use crate::session::{Accounts, Session};

pub(crate) struct Dispatcher {
    pub config: SharedConfig,
    pub accounts: Arc<Accounts>,
    pub hub: Arc<Hub>,
    pub player: PlayerTx,
    pub quit: Arc<Notify>,
    /// Numbers the plays and stops in the order they came in: a play whose
    /// tracks arrive after a newer one was served is dropped.
    pub turns: AtomicU64,
}

impl Dispatcher {
    pub async fn run(&self, command: Command) -> Answer {
        match command {
            Command::ConfigGet(args) => {
                let value = self.config.read().get(&args.key);
                let value = value.map_err(|err| bad(err.to_string()))?;
                data(&ConfigData {
                    key: args.key,
                    value,
                })
            }
            Command::ConfigSet(args) => {
                self.config
                    .set(&args.key, &args.value)
                    .map_err(|err| bad(err.to_string()))?;
                if args.key == "server" {
                    self.accounts.forget();
                }
                self.ask(Ask::ConfigChanged(args.key)).await
            }
            Command::OutputsList(_) => self.ask(Ask::Outputs).await,
            Command::Resolve(_) | Command::Search(_) => Err(later("searching")),
            Command::DevicesList(_) | Command::DevicesSend(_) | Command::DevicesHere(_) => {
                Err(later("other devices"))
            }
            Command::Play(args) => {
                elsewhere(&args.on)?;
                let session = self.accounts.session(true).await?;
                if args.item.is_none() && args.query.is_empty() {
                    return self.ask(Ask::Resume).await;
                }
                self.play(session, args).await
            }
            Command::QueueAdd(args) => self.add(args, false).await,
            Command::QueueNext(args) => self.add(args, true).await,
            command => {
                self.accounts.session(false).await?;
                let turn = matches!(command, Command::Stop(_) | Command::QueueClear(_));
                let ask = local(command)?;
                if turn {
                    let turn = self.turn();
                    return self.ask(Ask::Stopping(turn, Box::new(ask))).await;
                }
                self.ask(ask).await
            }
        }
    }

    async fn play(&self, session: Arc<Session>, args: PlayArgs) -> Answer {
        let turn = self.turn();
        let found = self.find(&session, args.item, args.shuffle, true).await?;
        let truncated = found.truncated;
        let ask = Ask::Play {
            turn,
            session,
            found,
        };
        data(&PlayData {
            queued: Some(self.added(ask, truncated).await?),
            device: self.config.device(),
            waiting_for_tap: false,
        })
    }

    async fn add(&self, args: QueueAddArgs, next: bool) -> Answer {
        let session = self.accounts.session(true).await?;
        let found = self.find(&session, args.item, false, false).await?;
        let truncated = found.truncated;
        let ask = Ask::Add {
            session,
            found,
            next: next || args.next,
        };
        data(&self.added(ask, truncated).await?)
    }

    async fn added(&self, ask: Ask, truncated: bool) -> Result<Queued, ErrorBody> {
        let (tx, rx) = oneshot::channel();
        self.player.send(Msg::Add(ask, tx));
        let Added { tracks, of } = rx.await.map_err(|_| gone())??;
        Ok(Queued {
            tracks,
            // beyond the server's cap the total is not known
            total: (!truncated).then_some(of),
            truncated: truncated || tracks < of,
        })
    }

    async fn find(
        &self,
        session: &Arc<Session>,
        item: Option<ItemRef>,
        shuffle: bool,
        with_rest: bool,
    ) -> Result<Found, ErrorBody> {
        let item = item.ok_or_else(|| later("playing by name"))?;
        let wanted = self.config.read().library.clone();
        let library = session.library(wanted).await.inspect_err(|err| {
            if err.code == ErrorCode::NotSignedIn {
                self.accounts.reject(session);
            }
        })?;
        items::find(session, &library, &item, shuffle, with_rest)
            .await
            .map_err(|err| self.accounts.failed(session, &err))
    }

    fn turn(&self) -> u64 {
        self.turns.fetch_add(1, Ordering::Relaxed) + 1
    }

    async fn ask(&self, ask: Ask) -> Answer {
        let (tx, rx) = oneshot::channel();
        self.player.send(Msg::Ask(ask, tx));
        rx.await.map_err(|_| gone())?
    }
}

/// The commands the player thread answers by itself.
fn local(command: Command) -> Result<Ask, ErrorBody> {
    let (on, ask) = match command {
        Command::Status(_) => (None, Ask::Status),
        Command::Pause(args) => (args.on, Ask::Pause),
        Command::Toggle(args) => (args.on, Ask::Toggle),
        Command::Next(args) => (args.on, Ask::Next),
        Command::Previous(args) => (args.on, Ask::Previous),
        Command::Seek(args) => (args.on, Ask::Seek(args.to)),
        Command::Volume(args) => (args.on, Ask::Volume(args.to)),
        Command::Stop(args) => (args.on, Ask::Stop),
        Command::QueueList(_) => (None, Ask::Queue),
        Command::QueueRemove(args) => (None, Ask::Remove(args)),
        Command::QueueMove(args) => (None, Ask::Move(args)),
        Command::QueueJump(args) => (None, Ask::Jump(args)),
        Command::QueueClear(_) => (None, Ask::Clear),
        other => return Err(bad(format!("{}: not here", other.name().as_str()))),
    };
    elsewhere(&on)?;
    Ok(ask)
}

fn elsewhere(on: &Option<String>) -> Result<(), ErrorBody> {
    match on {
        Some(_) => Err(later("other devices")),
        None => Ok(()),
    }
}

fn later(what: &str) -> ErrorBody {
    bad(format!("This version cannot do that yet: {what}"))
}

fn bad(message: String) -> ErrorBody {
    ErrorBody::new(ErrorCode::BadArgs, message)
}

fn gone() -> ErrorBody {
    ErrorBody::new(ErrorCode::Busy, "The player is stopping")
}

pub(crate) fn data(data: &impl serde::Serialize) -> Answer {
    Ok(Some(
        serde_json::to_value(data).expect("protocol types always serialise"),
    ))
}
