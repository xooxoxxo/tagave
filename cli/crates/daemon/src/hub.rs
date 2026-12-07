//! The subscribers, and whether anyone is signed in.

use std::sync::{Arc, Mutex, MutexGuard};

use tagave_proto::{ErrorBody, ErrorCode, Event, EventBody, EventName, Reply};
use tokio::sync::{Notify, mpsc};

use crate::clock::unix_ms;

/// Lines that wait for a client. A subscriber that falls this far behind is
/// dropped, so it holds up neither playback nor the others.
pub(crate) const OUTBOX: usize = 256;

/// One client's outgoing lines.
#[derive(Clone)]
pub(crate) struct Outbox {
    pub lines: mpsc::Sender<String>,
    /// Closes the connection.
    pub kill: Arc<Notify>,
}

struct Subscriber {
    /// The connection.
    id: u64,
    events: Vec<EventName>,
    out: Outbox,
}

impl Subscriber {
    fn send(&self, event: &Event) -> bool {
        let sent = self.out.lines.try_send(line(event)).is_ok();
        if !sent {
            self.out.kill.notify_one();
        }
        sent
    }
}

#[derive(Default)]
struct State {
    subscribers: Vec<Subscriber>,
    signed_out: bool,
}

#[derive(Default)]
pub(crate) struct Hub(Mutex<State>);

impl Hub {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn emit(&self, body: &EventBody) {
        let event = Event::new(unix_ms(), body);
        let name = body.name();
        let wants = |sub: &Subscriber| sub.events.contains(&name);
        self.state()
            .subscribers
            .retain(|sub| !wants(sub) || sub.send(&event));
    }

    pub fn error(&self, body: ErrorBody) {
        self.emit(&EventBody::Error(body));
    }

    /// Tells every subscriber, once per sign-in that ends.
    pub fn signed_out(&self) {
        let mut state = self.state();
        if !std::mem::replace(&mut state.signed_out, true) {
            let event = not_signed_in();
            state.subscribers.retain(|sub| sub.send(&event));
        }
    }

    pub fn signed_in(&self) {
        self.state().signed_out = false;
    }

    /// Sends `reply`, and from then on the events. A second subscribe on a
    /// connection replaces its first. False when the client is gone.
    pub fn subscribe(&self, id: u64, events: Vec<EventName>, out: Outbox, reply: &Reply) -> bool {
        let mut state = self.state();
        state.subscribers.retain(|sub| sub.id != id);
        let sub = Subscriber { id, events, out };
        // under the lock: no event gets in before the reply
        let mut alive = sub.out.lines.try_send(line(reply)).is_ok();
        if alive && state.signed_out {
            alive = sub.send(&not_signed_in());
        }
        if alive {
            state.subscribers.push(sub);
        }
        alive
    }

    pub fn leave(&self, id: u64) {
        self.state().subscribers.retain(|sub| sub.id != id);
    }
}

fn not_signed_in() -> Event {
    let body = ErrorBody::new(ErrorCode::NotSignedIn, "Not signed in");
    Event::new(unix_ms(), &EventBody::Error(body))
}

pub(crate) fn line(message: &impl serde::Serialize) -> String {
    let mut line = serde_json::to_string(message).expect("protocol types always serialise");
    line.push('\n');
    line
}
