//! Play events for the server: what started, finished or was skipped. Sent in
//! order, each tried once, and never in playback's way.

use std::sync::Arc;

use tagave_api::{ApiError, PlayEvent};
use tokio::runtime::Handle;
use tokio::sync::mpsc;

use crate::session::{Accounts, Session};

/// The longest play the server takes: a day.
pub(crate) const MAX_MS: u64 = 24 * 3600 * 1000;

#[derive(Clone)]
pub(crate) struct Reporter(mpsc::Sender<(Arc<Session>, PlayEvent)>);

impl Reporter {
    pub fn start(rt: &Handle, accounts: Arc<Accounts>) -> Self {
        let (tx, mut rx) = mpsc::channel::<(Arc<Session>, PlayEvent)>(256);
        rt.spawn(async move {
            while let Some((session, event)) = rx.recv().await {
                if let Err(ApiError::Unauthorized) = session.api.play_event(&event).await {
                    accounts.reject(&session);
                }
            }
        });
        Self(tx)
    }

    /// Dropped when 256 are waiting (a server that does not answer).
    pub fn send(&self, session: &Arc<Session>, event: PlayEvent) {
        let _ = self.0.try_send((session.clone(), event));
    }
}
