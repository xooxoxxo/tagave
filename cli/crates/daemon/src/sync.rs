//! The queue on the server. One thing at a time, in the order that
//! [`Wants`] gives, so a write always starts from the revision that the one
//! before it made.

use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use tagave_api::{ApiError, QueueWrite};
use tagave_proto::{ErrorBody, ErrorCode};
use tokio::sync::{mpsc, oneshot};
use tokio::time::{Instant, sleep_until, timeout};

use crate::device::{CALL, Devices};
use crate::errors::{self, Verdict, is_final, verdict};
use crate::player::{Added, Edit, Msg, News, NotDone, Plan, Wants};
use crate::session::Session;

/// The server looks every album of the queue up.
const READ: Duration = Duration::from_secs(30);
/// A handed-off queue that cannot be read is not waited for much longer than
/// the device that sent it does.
const HANDOFF_TRIES: u32 = 4;
/// How often an edit is made again on a queue that keeps changing.
const EDIT_TRIES: u32 = 4;

/// What a client's command needs of the queue on the server. It runs once the
/// copy here is up to date.
pub(crate) enum Job {
    Edit(Edit, oneshot::Sender<Result<Option<Added>, ErrorBody>>),
    /// The copy is up to date; `true`: the place is to be saved too.
    Settle(bool, oneshot::Sender<Result<(), ErrorBody>>),
}

impl Job {
    pub fn refuse(self, why: ErrorBody) {
        match self {
            Self::Edit(_, reply) => drop(reply.send(Err(why))),
            Self::Settle(_, reply) => drop(reply.send(Err(why))),
        }
    }
}

/// A step that failed and is tried again.
struct Again {
    step: Wants,
    tries: u32,
    at: Instant,
    why: ErrorBody,
}

impl Devices {
    /// Ends with an error that trying again does not fix.
    pub async fn sync(
        &self,
        session: &Arc<Session>,
        jobs: &mut mpsc::UnboundedReceiver<Job>,
    ) -> Result<Infallible, ApiError> {
        let mut again: Option<Again> = None;
        let mut save_at: Option<Instant> = None;
        loop {
            let Some(wants) = self.player.get(Msg::Wants).await else {
                return std::future::pending().await;
            };
            let now = Instant::now();
            again = again.filter(|again| again.step == wants);
            let due = match (&again, wants) {
                (Some(again), _) => Some(again.at),
                (None, Wants::Nothing) => None,
                (None, Wants::Save) => Some(*save_at.get_or_insert(now + self.tuning.save)),
                (None, _) => Some(now),
            };
            if wants != Wants::Save {
                save_at = None;
            }
            if due.is_some_and(|due| due <= now) {
                save_at = None;
                let tries = again.as_ref().map_or(0, |again| again.tries);
                again = match self.step(session, wants, tries).await {
                    Ok(()) => None,
                    Err(err) if is_final(&err) => return Err(err),
                    Err(err) => {
                        let mut tries = tries;
                        let at = Instant::now() + self.tuning.wait(&mut tries);
                        Some(Again {
                            step: wants,
                            tries,
                            at,
                            why: errors::body(&err),
                        })
                    }
                };
                continue;
            }
            let later = async {
                match due {
                    Some(due) => sleep_until(due).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                () = self.wakes.sync.notified() => {}
                () = later => {}
                Some(job) = jobs.recv() => match again.as_ref().filter(|a| a.step != Wants::Save) {
                    // what is here is not what the server has
                    Some(again) => job.refuse(again.why.clone()),
                    None => self.run_job(session, job).await?,
                },
            }
        }
    }

    /// An error is worth another try, or final.
    async fn step(&self, session: &Arc<Session>, wants: Wants, tries: u32) -> Result<(), ApiError> {
        match wants {
            Wants::Claim => {
                let Some(Some((claim, write))) = self.player.get(Msg::ClaimWrite).await else {
                    return Ok(());
                };
                let written = self.put(session, &write).await;
                let (answer, done) = self.outcome(written);
                self.tell(session, News::Claimed(claim, answer));
                done
            }
            Wants::Save => {
                let Some(Some((moved, write))) = self.player.get(Msg::SaveWrite).await else {
                    return Ok(());
                };
                match self.put(session, &write).await {
                    Err(ApiError::Conflict) => {
                        self.tell(session, News::Stale);
                        Ok(())
                    }
                    written => {
                        let (answer, done) = self.outcome(written);
                        self.tell(session, News::Saved(moved, answer));
                        done
                    }
                }
            }
            Wants::TakeOver(_) | Wants::Read(_) => self.read(session, wants, tries).await,
            Wants::Nothing => Ok(()),
        }
    }

    /// Drops the read when something more urgent or newer comes.
    async fn read(&self, session: &Arc<Session>, wants: Wants, tries: u32) -> Result<(), ApiError> {
        let newer = async {
            loop {
                self.wakes.sync.notified().await;
                if self.player.get(Msg::Wants).await != Some(wants) {
                    return;
                }
            }
        };
        let queue = tokio::select! {
            queue = timeout(READ, session.api.queue()) => queue,
            () = newer => return Ok(()),
        };
        let queue = queue.unwrap_or_else(|_| Err(ApiError::Net("timed out".into())));
        match (wants, queue) {
            (Wants::TakeOver(n), Ok(queue)) => {
                self.tell(session, News::TakeOver(n, Ok(Box::new(queue))));
            }
            (Wants::TakeOver(n), Err(err)) if !is_final(&err) => {
                if verdict(&err) == Verdict::Retry && tries + 1 < HANDOFF_TRIES {
                    return Err(err);
                }
                let why = errors::body(&err);
                self.tell(session, News::TakeOver(n, Err(why)));
                return Ok(());
            }
            (Wants::Read(n), Ok(queue)) => self.tell(session, News::Read(n, Box::new(queue))),
            (_, Ok(_)) => {}
            (_, Err(err)) => {
                let why = errors::body(&err);
                self.world.send_modify(|world| world.down = Some(why));
                return Err(err);
            }
        }
        self.world.send_modify(|world| {
            world.synced = true;
            world.down = None;
        });
        Ok(())
    }

    async fn put(&self, session: &Session, write: &QueueWrite) -> Result<u64, ApiError> {
        match timeout(CALL, session.api.put_queue(write)).await {
            Ok(written) => Ok(written?.revision),
            Err(_) => Err(ApiError::Net("timed out".into())),
        }
    }

    /// What the player is told about a write, and what the loop does next.
    fn outcome(
        &self,
        written: Result<u64, ApiError>,
    ) -> (Result<u64, NotDone>, Result<(), ApiError>) {
        match written {
            Ok(revision) => (Ok(revision), Ok(())),
            Err(err) if is_final(&err) || verdict(&err) == Verdict::Retry => {
                (Err(NotDone::Later), Err(err))
            }
            Err(err) => {
                let why = errors::body(&err);
                self.hub.error(why);
                (Err(NotDone::No), Ok(()))
            }
        }
    }

    fn tell(&self, session: &Arc<Session>, news: News) {
        self.player.send(Msg::News(session.clone(), news));
    }

    async fn run_job(&self, session: &Arc<Session>, job: Job) -> Result<(), ApiError> {
        let failed = |err: ApiError| {
            let why = errors::body(&err);
            (why, if is_final(&err) { Err(err) } else { Ok(()) })
        };
        match job {
            Job::Edit(edit, reply) => match self.edit(session, edit).await {
                Ok(answer) => {
                    let _ = reply.send(answer);
                }
                Err(err) => {
                    let (why, done) = failed(err);
                    let _ = reply.send(Err(why));
                    return done;
                }
            },
            Job::Settle(save, reply) => {
                let saved = match save {
                    true => match self.step(session, Wants::Save, 0).await {
                        Ok(()) => self.catch_up(session).await,
                        failed => failed,
                    },
                    false => Ok(()),
                };
                if let Err(err) = saved {
                    let (why, done) = failed(err);
                    let _ = reply.send(Err(why));
                    return done;
                }
                let _ = reply.send(Ok(()));
            }
        }
        Ok(())
    }

    /// Does what is more urgent than a save.
    async fn catch_up(&self, session: &Arc<Session>) -> Result<(), ApiError> {
        while let Some(wants @ (Wants::Claim | Wants::TakeOver(_) | Wants::Read(_))) =
            self.player.get(Msg::Wants).await
        {
            self.step(session, wants, HANDOFF_TRIES).await?;
        }
        Ok(())
    }

    async fn edit(
        &self,
        session: &Arc<Session>,
        edit: Edit,
    ) -> Result<Result<Option<Added>, ErrorBody>, ApiError> {
        for _ in 0..EDIT_TRIES {
            let plan = self.player.get(|reply| Msg::Plan(edit.clone(), reply));
            let written = match plan.await {
                None => break,
                Some(Err(why)) => return Ok(Err(why)),
                Some(Ok(Plan::Done(added))) => return Ok(Ok(added)),
                Some(Ok(Plan::Delete(edit, over))) => {
                    let deleted = timeout(CALL, session.api.clear_queue()).await;
                    deleted.unwrap_or_else(|_| Err(ApiError::Net("timed out".into())))?;
                    Ok((edit, over, 0, None))
                }
                Some(Ok(Plan::Write(edit, write, over, added))) => {
                    let written = self.put(session, &write).await;
                    written.map(|revision| (edit, over, revision, added))
                }
            };
            match written {
                Ok((edit, over, revision, added)) => {
                    self.tell(session, News::Edited(edit, over, revision));
                    return Ok(Ok(added));
                }
                Err(ApiError::Conflict) => {
                    // made again on the queue as it is now
                    self.tell(session, News::Stale);
                    self.catch_up(session).await?;
                }
                Err(err) => return Err(err),
            }
        }
        let why = "The queue changed on another device";
        Ok(Err(ErrorBody::new(ErrorCode::Busy, why)))
    }
}
