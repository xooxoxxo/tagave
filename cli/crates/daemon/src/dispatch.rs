//! Runs one command. What needs the server happens here, in the client's own
//! task; the player thread only gets the result.
//!
//! What another device has to do with is in `remote`.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};

use tagave_api::ApiError;
use tagave_proto::{
    Command, ConfigData, CoverData, ErrorBody, ErrorCode, ItemRef, PlayArgs, PlayData,
    QueueAddArgs, Queued, SearchData,
};
use tokio::sync::{Notify, oneshot};

use crate::SharedConfig;
use crate::covers::Covers;
use crate::device::{Devices, Try};
use crate::hub::Hub;
use crate::items::{self, Found};
use crate::lookup::{self, Name};
use crate::player::{Added, Answer, Ask, Edit, Msg, PlayerTx};
use crate::session::{Accounts, Session};
use crate::sync::Job;

pub(crate) struct Dispatcher {
    pub config: SharedConfig,
    pub accounts: Arc<Accounts>,
    pub hub: Arc<Hub>,
    pub player: PlayerTx,
    pub devices: Arc<Devices>,
    pub covers: Covers,
    pub quit: Arc<Notify>,
    /// After `quit` no request is begun: its client can safely ask the next
    /// daemon.
    pub stopping: AtomicBool,
    /// Numbers the commands in the order they came in, so that tracks which
    /// arrive late do not undo a newer command.
    pub turns: AtomicU64,
    /// Plays and adds whose tracks are being looked up.
    pub coming: AtomicUsize,
}

struct Coming<'a>(&'a AtomicUsize);

impl<'a> Coming<'a> {
    fn new(count: &'a AtomicUsize) -> Self {
        count.fetch_add(1, Ordering::AcqRel);
        Self(count)
    }
}

impl Drop for Coming<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

impl Dispatcher {
    pub async fn run(&self, command: Command) -> Answer {
        // before anything that waits
        let turn = self.turns.fetch_add(1, Ordering::Relaxed) + 1;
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
                let before = self.config.set(&args.key, &args.value);
                let before = before.map_err(|err| bad(err.to_string()))?;
                let same_server = before.server == self.config.read().server;
                if !same_server {
                    self.accounts.forget();
                } else if args.key == "server" {
                    self.accounts.check_again().await;
                }
                self.ask(Ask::ConfigChanged(args.key, Box::new(before)))
                    .await
            }
            Command::OutputsList(_) => self.ask(Ask::Outputs).await,
            Command::Resolve(args) => {
                let session = self.accounts.session(true).await?;
                let library = self.library(&session).await?;
                let found = lookup::matches(&session, &library, &args.into()).await;
                data(&self.done(&session, found)??.resolved())
            }
            Command::Search(args) => {
                let session = self.accounts.session(true).await?;
                let library = self.library(&session).await?;
                let found = lookup::search(&session, &library, &args.into()).await;
                let results = self.done(&session, found)?;
                data(&SearchData { results })
            }
            Command::LoginCheck(args) => {
                let session = self.accounts.session(true).await?;
                if !session.matches_login(&args.fingerprint) {
                    return Err(ErrorBody::new(
                        ErrorCode::NotSignedIn,
                        "The player loaded a different sign-in",
                    ));
                }
                Ok(None)
            }
            Command::Status(_) => {
                self.accounts.session(false).await?;
                let _ = self.ready(Try::No).await;
                self.ask(Ask::Status).await
            }
            Command::QueueList(_) => {
                self.accounts.session(false).await?;
                let _ = self.settle(Try::Look, false).await;
                self.ask(Ask::Queue).await
            }
            Command::Play(args) => {
                let session = self.accounts.session(true).await?;
                if args.item.is_none() && args.query.is_empty() {
                    return self.resume(&session, args.on).await;
                }
                self.play(turn, session, args).await
            }
            Command::QueueAdd(args) => self.add(turn, args, false).await,
            Command::QueueNext(args) => self.add(turn, args, true).await,
            Command::QueueRemove(args) => self.edit(Edit::Remove(args)).await,
            Command::QueueMove(args) => self.edit(Edit::Move(args)).await,
            Command::QueueClear(_) => self.edit(Edit::Clear(turn)).await,
            Command::Cover(args) => {
                let session = self.accounts.session(false).await?;
                let url = self.player.get(|reply| Msg::CoverUrl(args.track, reply));
                let Some(url) = url.await.ok_or_else(gone)?? else {
                    return data(&CoverData { path: None });
                };
                let (limit, max) = (self.devices.tuning.call, self.config.read().cache_max.0);
                let path = self.covers.get(&session, &url, limit, max).await;
                let path = self.done(&session, path)?;
                data(&CoverData {
                    path: path.map(|path| path.to_string_lossy().into_owned()),
                })
            }
            Command::DevicesList(_) => self.devices_list().await,
            Command::DevicesSend(args) => self.send(&args.to).await,
            Command::DevicesHere(_) => self.here().await,
            command => {
                let session = self.accounts.session(false).await?;
                self.steer(&session, turn, command).await
            }
        }
    }

    async fn play(&self, turn: u64, session: Arc<Session>, args: PlayArgs) -> Answer {
        let target = match &args.on {
            Some(on) => self.target(on).await?,
            None => {
                self.devices.nudge(Try::Act);
                None
            }
        };
        let name = Name::new(args.kind, &args.query, args.pick, args.first);
        let (item, found) = self
            .find(&session, args.item, name, args.shuffle, true)
            .await?;
        let context = found.context(&item);
        if let Some(target) = target {
            return self.hand_off(&session, turn, &target, found, context).await;
        }
        let truncated = found.truncated;
        let play = |reply| Msg::Play {
            turn,
            session,
            found,
            context,
            reply,
        };
        let added = self.player.get(play).await.ok_or_else(gone)??;
        data(&PlayData {
            queued: Some(queued(added, truncated)),
            device: self.config.device(),
            waiting_for_tap: false,
        })
    }

    async fn add(&self, turn: u64, args: QueueAddArgs, next: bool) -> Answer {
        let session = self.accounts.session(true).await?;
        let name = Name::new(args.kind, &args.query, args.pick, args.first);
        let (_, found) = self.find(&session, args.item, name, false, false).await?;
        let truncated = found.truncated;
        let edit = Edit::Add {
            turn,
            session: session.clone(),
            found: Arc::new(found),
            next: next || args.next,
        };
        let added = self.change(session, edit).await?;
        match added {
            Some(added) => data(&queued(added, truncated)),
            None => Ok(None),
        }
    }

    async fn edit(&self, edit: Edit) -> Answer {
        let session = self.accounts.session(false).await?;
        self.change(session, edit).await?;
        Ok(None)
    }

    /// Changes the person's queue, on the server and then here.
    async fn change(&self, session: Arc<Session>, edit: Edit) -> Result<Option<Added>, ErrorBody> {
        self.ready(Try::Act).await?;
        let (tx, rx) = oneshot::channel();
        self.devices.send_job(Job::Edit(session, edit, tx));
        rx.await.map_err(|_| no_answer())?
    }

    /// The tracks of `item`, or of what `name` means.
    async fn find(
        &self,
        session: &Arc<Session>,
        item: Option<ItemRef>,
        name: Name,
        shuffle: bool,
        with_rest: bool,
    ) -> Result<(ItemRef, Found), ErrorBody> {
        let _coming = Coming::new(&self.coming);
        let library = self.library(session).await?;
        let item = match item {
            Some(item) => item,
            None => {
                let found = lookup::matches(session, &library, &name).await;
                self.done(session, found)??.one(&name)?
            }
        };
        let found = items::find(session, &library, &item, shuffle, with_rest).await;
        Ok((item, self.done(session, found)?))
    }

    async fn library(&self, session: &Arc<Session>) -> Result<String, ErrorBody> {
        let wanted = self.config.read().library.clone();
        session.library(wanted).await.inspect_err(|err| {
            if err.code == ErrorCode::NotSignedIn {
                self.accounts.reject(session);
            }
        })
    }

    fn done<T>(&self, session: &Arc<Session>, answer: Result<T, ApiError>) -> Result<T, ErrorBody> {
        answer.map_err(|err| self.accounts.failed(session, &err))
    }

    /// Asks the player thread.
    pub async fn ask(&self, ask: Ask) -> Answer {
        let answer = self.player.get(|reply| Msg::Ask(ask, reply)).await;
        answer.ok_or_else(gone)?
    }
}

fn queued(Added { tracks, of }: Added, truncated: bool) -> Queued {
    Queued {
        tracks,
        // beyond the server's cap the total is not known
        total: (!truncated).then_some(of),
        truncated: truncated || tracks < of,
    }
}

pub(crate) fn bad(message: String) -> ErrorBody {
    ErrorBody::new(ErrorCode::BadArgs, message)
}

pub(crate) fn no_answer() -> ErrorBody {
    ErrorBody::new(ErrorCode::Server, "The server did not answer")
}

pub(crate) fn gone() -> ErrorBody {
    ErrorBody::new(ErrorCode::Busy, "The player is stopping")
}

pub(crate) fn data(data: &impl serde::Serialize) -> Answer {
    Ok(Some(
        serde_json::to_value(data).expect("protocol types always serialise"),
    ))
}
