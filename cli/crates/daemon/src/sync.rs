//! The queue on the server. One thing at a time, in the order that
//! [`Wants`] gives, so a write always starts from the revision that the one
//! before it made.

use std::convert::Infallible;
use std::sync::Arc;

use tagave_api::{ApiError, QueueWrite};
use tagave_proto::{ErrorBody, ErrorCode};
use tokio::sync::{mpsc, oneshot};
use tokio::time::{Instant, sleep_until, timeout};

use crate::device::Devices;
use crate::errors::{self, is_away, is_final};
use crate::player::{Added, Edit, Msg, News, NotDone, Plan, Wants};
use crate::session::Session;

/// A handed-off queue that cannot be read is not waited for much longer than
/// the device that sent it does.
const HANDOFF_TRIES: u32 = 3;
/// How often an edit is made again on a queue that keeps changing.
const EDIT_TRIES: u32 = 4;

/// What a client's command needs of the queue on the server. It runs once the
/// copy here is up to date.
pub(crate) enum Job {
    /// With the sign-in it was asked under: it is made under that one only.
    Edit(
        Arc<Session>,
        Edit,
        oneshot::Sender<Result<Option<Added>, ErrorBody>>,
    ),
    /// The copy is up to date; `true`: the place is to be saved too.
    Settle(bool, oneshot::Sender<Result<(), ErrorBody>>),
}

impl Job {
    pub fn refuse(self, why: ErrorBody) {
        match self {
            Self::Edit(_, _, reply) => drop(reply.send(Err(why))),
            Self::Settle(_, reply) => drop(reply.send(Err(why))),
        }
    }
}

/// The server was away at the last step.
struct Away {
    step: Wants,
    /// When to try again.
    at: Instant,
    why: ErrorBody,
}

/// Whether this is a play or a handoff other than the one that failed. Reading
/// the queue for a play and sending it belong together.
fn is_new(failed: Wants, wants: Wants) -> bool {
    use Wants::{Check, Claim, TakeOver};
    match (failed, wants) {
        (Claim(old) | Check(old), Claim(n) | Check(n)) => old != n,
        (_, Claim(_) | Check(_) | TakeOver(_)) => failed != wants,
        _ => false,
    }
}

impl Devices {
    /// Ends with an error that trying again does not fix.
    pub async fn sync(
        &self,
        session: &Arc<Session>,
        jobs: &mut mpsc::UnboundedReceiver<Job>,
    ) -> Result<Infallible, ApiError> {
        let mut ups = self.ups.subscribe();
        let mut away: Option<Away> = None;
        let mut tries = 0;
        // of the same handoff
        let mut reads = 0;
        let mut save_at: Option<Instant> = None;
        loop {
            let Some(wants) = self.player.get(Msg::Wants).await else {
                return std::future::pending().await;
            };
            let now = Instant::now();
            if wants != Wants::Save {
                save_at = None;
            }
            let due = match (&away, wants) {
                (_, Wants::Nothing) => {
                    away = None;
                    None
                }
                // a new play or handoff does not wait for an old failure
                (Some(away), _) if is_new(away.step, wants) => Some(now),
                (Some(away), _) => Some(away.at),
                (None, Wants::Save) => Some(*save_at.get_or_insert(now + self.tuning.save)),
                (None, _) => Some(now),
            };
            if due.is_some_and(|due| due <= now) {
                save_at = None;
                if away.as_ref().is_none_or(|away| away.step != wants) {
                    reads = 0;
                }
                reads += 1;
                ups.mark_unchanged();
                match self.step(session, wants, reads).await {
                    // dropped or given up: that says nothing about the server
                    Ok(false) => {}
                    Ok(true) => {
                        if away.take().is_some() {
                            self.back();
                        }
                        // the claim it is for may fail again
                        if !matches!(wants, Wants::Check(_)) {
                            tries = 0;
                        }
                    }
                    Err(err) if is_final(&err) => return Err(err),
                    Err(err) => {
                        away = Some(Away {
                            step: wants,
                            at: Instant::now() + self.tuning.away(&mut tries),
                            why: errors::body(&err),
                        });
                    }
                }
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
                _ = ups.changed() => {
                    if let Some(away) = &mut away {
                        away.at = Instant::now();
                    }
                }
                Some(job) = jobs.recv() => {
                    // what is here may not be what the server has
                    match self.catch_up(session).await {
                        Ok(()) => {
                            // a save that failed goes on waiting
                            if away.take_if(|away| away.step != Wants::Save).is_some() {
                                self.back();
                            }
                            self.run_job(session, job).await?;
                        }
                        Err(err) => {
                            let why = away.as_ref().map(|away| away.why.clone());
                            job.refuse(why.unwrap_or_else(|| errors::body(&err)));
                            if is_final(&err) {
                                return Err(err);
                            }
                        }
                    }
                }
            }
        }
    }

    /// True when the server answered. An error is worth another try, or final.
    async fn step(
        &self,
        session: &Arc<Session>,
        wants: Wants,
        tries: u32,
    ) -> Result<bool, ApiError> {
        match wants {
            Wants::Claim(_) => {
                let Some(Some((claim, write))) = self.player.get(Msg::ClaimWrite).await else {
                    return Ok(false);
                };
                let written = self.put(session, &write).await;
                let (answer, done) = self.outcome(written);
                if answer.is_ok() {
                    // it can come in place of the first read
                    self.synced();
                }
                self.tell(session, News::Claimed(claim, answer));
                done.map(|()| true)
            }
            Wants::Save => {
                let Some(Some((moved, write))) = self.player.get(Msg::SaveWrite).await else {
                    return Ok(false);
                };
                match self.put(session, &write).await {
                    Err(ApiError::Conflict) => {
                        self.tell(session, News::Stale);
                        Ok(true)
                    }
                    written => {
                        let (answer, done) = self.outcome(written);
                        self.tell(session, News::Saved(moved, answer));
                        done.map(|()| true)
                    }
                }
            }
            Wants::Check(_) | Wants::TakeOver(_) | Wants::Read(_) => {
                self.read(session, wants, tries).await
            }
            Wants::Nothing => Ok(false),
        }
    }

    /// Drops the read when something more urgent or newer comes.
    async fn read(
        &self,
        session: &Arc<Session>,
        wants: Wants,
        tries: u32,
    ) -> Result<bool, ApiError> {
        let newer = async {
            loop {
                self.wakes.sync.notified().await;
                if self.player.get(Msg::Wants).await != Some(wants) {
                    return;
                }
            }
        };
        let queue = tokio::select! {
            queue = timeout(self.tuning.lookup, session.api.queue()) => queue,
            () = newer => return Ok(false),
        };
        let queue = queue.unwrap_or_else(|_| Err(ApiError::Net("timed out".into())));
        match (wants, queue) {
            (Wants::TakeOver(n), Ok(queue)) => {
                self.tell(session, News::TakeOver(n, Ok(Box::new(queue))));
            }
            (Wants::TakeOver(n), Err(err)) if !is_final(&err) => {
                if is_away(&err) && tries < HANDOFF_TRIES {
                    return Err(err);
                }
                let why = errors::body(&err);
                self.tell(session, News::TakeOver(n, Err(why)));
                return Ok(false);
            }
            (Wants::Check(n), Ok(queue)) => self.tell(session, News::Checked(n, Box::new(queue))),
            (Wants::Read(n), Ok(queue)) => self.tell(session, News::Read(n, Box::new(queue))),
            (_, Ok(_)) => {}
            (_, Err(err)) => {
                if let Wants::Check(n) = wants {
                    self.tell(session, News::Unchecked(n));
                }
                let why = errors::body(&err);
                self.world.send_modify(|world| world.down = Some(why));
                return Err(err);
            }
        }
        self.synced();
        Ok(true)
    }

    /// The queue here is the server's.
    fn synced(&self) {
        self.world.send_modify(|world| {
            world.synced = true;
            world.down = None;
        });
    }

    async fn delete(&self, session: &Session) -> Result<(), ApiError> {
        let deleted = timeout(self.tuning.call, session.api.clear_queue()).await;
        deleted.unwrap_or_else(|_| Err(ApiError::Net("timed out".into())))
    }

    async fn put(&self, session: &Session, write: &QueueWrite) -> Result<u64, ApiError> {
        match timeout(self.tuning.call, session.api.put_queue(write)).await {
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
            Err(err) if is_final(&err) || is_away(&err) => (Err(NotDone::Later), Err(err)),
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
            Job::Edit(asked, _, reply) if !Arc::ptr_eq(&asked, session) => {
                let why = "Signed in again since it was asked for";
                let _ = reply.send(Err(ErrorBody::new(ErrorCode::Busy, why)));
            }
            Job::Edit(_, edit, reply) => match self.edit(session, edit).await {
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
                        Ok(_) => self.catch_up(session).await,
                        Err(err) => Err(err),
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
        while let Some(
            wants @ (Wants::Claim(_) | Wants::Check(_) | Wants::TakeOver(_) | Wants::Read(_)),
        ) = self.player.get(Msg::Wants).await
        {
            self.step(session, wants, HANDOFF_TRIES).await?;
        }
        Ok(())
    }

    async fn edit(
        &self,
        session: &Arc<Session>,
        mut edit: Edit,
    ) -> Result<Result<Option<Added>, ErrorBody>, ApiError> {
        for _ in 0..EDIT_TRIES {
            let plan = self.player.get(|reply| Msg::Plan(edit.clone(), reply));
            let written = match plan.await {
                None => break,
                Some(Err(why)) => return Ok(Err(why)),
                Some(Ok(Plan::Done(added))) => return Ok(Ok(added)),
                Some(Ok(Plan::Delete(change))) => {
                    self.delete(session).await?;
                    Ok((change, 0, None))
                }
                Some(Ok(Plan::Empty(again, write, change))) => {
                    edit = again;
                    // once the empty queue is written the edit is done; the
                    // delete only forgets it, and a failed one leaves an
                    // empty queue at the revision written
                    match self.put(session, &write).await {
                        Ok(revision) => match self.delete(session).await {
                            Ok(()) => Ok((change, 0, None)),
                            Err(_) => Ok((change, revision, None)),
                        },
                        Err(err) => Err(err),
                    }
                }
                Some(Ok(Plan::Write(again, write, change, added))) => {
                    edit = again;
                    let written = self.put(session, &write).await;
                    written.map(|revision| (change, revision, added))
                }
            };
            match written {
                Ok((change, revision, added)) => {
                    self.tell(session, News::Edited(change, revision));
                    // the answer comes once it is done here too
                    let _ = self.player.get(Msg::Wants).await;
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

#[cfg(test)]
mod tests {
    use super::{Wants, is_new};

    #[test]
    fn only_a_new_play_or_handoff_skips_a_back_off() {
        use Wants::{Check, Claim, Read, Save, TakeOver};
        for (failed, wants, skips) in [
            (Save, Check(1), true),
            (Save, Claim(1), true),
            (Read(1), Check(1), true),
            (Check(1), Check(1), false),
            (Claim(1), Check(1), false),
            (Check(1), Claim(1), false),
            (Check(1), Check(2), true),
            (Claim(1), Claim(2), true),
            (Claim(1), TakeOver(1), true),
            (TakeOver(1), TakeOver(1), false),
            (Claim(1), Save, false),
            (Save, Read(1), false),
        ] {
            assert_eq!(is_new(failed, wants), skips, "{failed:?} {wants:?}");
        }
    }
}
