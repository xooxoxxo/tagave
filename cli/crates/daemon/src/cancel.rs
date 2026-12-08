//! Stops the network work behind one loaded track. Threads that wait for
//! that work wait on a channel, which closes when its task is aborted.

use std::future::Future;
use std::sync::{Arc, Mutex};

use tokio::runtime::Handle;
use tokio::sync::oneshot;
use tokio::task::AbortHandle;

#[derive(Default)]
struct State {
    cancelled: bool,
    tasks: Vec<AbortHandle>,
}

#[derive(Clone, Default)]
pub(crate) struct Cancel(Arc<Mutex<State>>);

impl Cancel {
    pub fn cancel(&self) {
        let mut state = self.0.lock().unwrap_or_else(|p| p.into_inner());
        state.cancelled = true;
        for task in state.tasks.drain(..) {
            task.abort();
        }
    }

    /// Stops what runs now; more can be started.
    pub fn stop(&self) {
        let mut state = self.0.lock().unwrap_or_else(|p| p.into_inner());
        for task in state.tasks.drain(..) {
            task.abort();
        }
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).cancelled
    }

    /// Starts `work`. `None` when cancelled.
    pub fn start(
        &self,
        rt: &Handle,
        work: impl Future<Output = ()> + Send + 'static,
    ) -> Option<AbortHandle> {
        let mut state = self.0.lock().unwrap_or_else(|p| p.into_inner());
        if state.cancelled {
            return None;
        }
        let task = rt.spawn(work).abort_handle();
        state.tasks.retain(|task| !task.is_finished());
        state.tasks.push(task.clone());
        Some(task)
    }

    /// Runs `work` from a thread outside the runtime and waits for it.
    /// `None` when cancelled.
    pub fn wait<T: Send + 'static>(
        &self,
        rt: &Handle,
        work: impl Future<Output = T> + Send + 'static,
    ) -> Option<T> {
        let (tx, rx) = oneshot::channel();
        self.start(rt, async move {
            let _ = tx.send(work.await);
        })?;
        rx.blocking_recv().ok()
    }
}

/// Cancels when dropped.
pub(crate) struct CancelOnDrop(pub Cancel);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}
