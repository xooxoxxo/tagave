//! Play events for the server: what started, finished or was skipped. Sent in
//! order, and never in playback's way.
//!
//! The server counts every event it gets and cannot tell a repeat. So an event
//! is sent again only when no connection was made; one whose answer got lost
//! may have been counted, and is left at that.

use std::sync::Arc;
use std::time::{Duration, Instant};

use tagave_api::{ApiError, PlayEvent};
use tokio::runtime::Handle;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::clock::{iso, unix_ms};
use crate::fetch::Tuning;
use crate::session::{Accounts, Session};

/// The longest play the server takes: a day.
pub(crate) const MAX_MS: u64 = 24 * 3600 * 1000;
/// Waits of 0.5, 1, 2, 4 and 5 s.
const RETRIES: u32 = 5;
/// An event sent later than this says when it happened. Until then the
/// server's clock is the better one.
const LATE: Duration = Duration::from_secs(2);

struct Report {
    session: Arc<Session>,
    event: PlayEvent,
    made: Instant,
    unix_ms: i64,
}

pub(crate) struct Reporter(mpsc::Sender<Report>);

impl Reporter {
    /// The task ends when the reporter is dropped and all is sent.
    pub fn start(rt: &Handle, accounts: Arc<Accounts>, tuning: Tuning) -> (Self, JoinHandle<()>) {
        let (tx, mut rx) = mpsc::channel::<Report>(256);
        let task = rt.spawn(async move {
            while let Some(report) = rx.recv().await {
                if let Err(ApiError::Unauthorized) = deliver(&report, tuning).await {
                    accounts.reject(&report.session);
                }
            }
        });
        (Self(tx), task)
    }

    /// Dropped when 256 are waiting (a server that does not answer).
    pub fn send(&self, session: &Arc<Session>, event: PlayEvent) {
        let _ = self.0.try_send(Report {
            session: session.clone(),
            event,
            made: Instant::now(),
            unix_ms: unix_ms(),
        });
    }
}

async fn deliver(report: &Report, tuning: Tuning) -> Result<(), ApiError> {
    let mut event = report.event.clone();
    let mut tries = 0;
    loop {
        if report.made.elapsed() > LATE {
            event.at = Some(iso(report.unix_ms));
        }
        match report.session.api.play_event(&event).await {
            Err(ApiError::Connect(_)) if tries < RETRIES => tuning.pause(&mut tries).await,
            answer => return answer,
        }
    }
}
