//! The person's event stream (`GET /me/player/events`).

use std::collections::VecDeque;
use std::fmt;
use std::pin::Pin;
use std::time::Duration;

use reqwest::Response;
use tokio::time::{Instant, sleep_until, timeout_at};

use crate::client::net;
use crate::types::{CommandWire, PlayerEvent};
use crate::{ApiError, Client, Result};

#[cfg(test)]
mod tests;

/// Silence that means the connection is dead; the server pings every 15 s.
const QUIET: Duration = Duration::from_secs(40);
/// Waits before a reconnect, in seconds: the last one again and again.
const BACKOFF: [u64; 6] = [1, 2, 4, 8, 16, 30];
/// A connection that lasted this long starts the waits over.
const SETTLED: Duration = Duration::from_secs(60);
/// The longest wait a server's `retry:` can ask for.
const RETRY_MAX: Duration = Duration::from_secs(30);
const FRAME_MAX: usize = 4 * 1024 * 1024;

/// Events, across reconnects. Each connection starts with
/// [`PlayerEvent::Hello`]; what happened in between is not repeated.
pub struct SseStream(Reader<Response>);

impl fmt::Debug for SseStream {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SseStream")
    }
}

impl SseStream {
    pub(crate) async fn open(client: Client) -> Result<Self> {
        let first = client.connect_events().await?;
        let connect = move || -> Connecting<Response> {
            let client = client.clone();
            Box::pin(async move { client.connect_events().await })
        };
        Ok(Self(Reader::new(first, Box::new(connect))))
    }

    /// The next event. A lost connection is replaced, after 1 s and then
    /// longer, and never sooner than the server's `retry:`.
    ///
    /// An error is one that trying again does not fix, such as
    /// [`ApiError::Unauthorized`] once this terminal is signed out. Calling
    /// again tries anyway, after the same waits.
    ///
    /// Safe to drop and call again, as in a `select!` loop.
    pub async fn next(&mut self) -> Result<PlayerEvent> {
        self.0.next().await
    }

    /// The server answers again: a reconnect that waits is made now. One that
    /// is being made is followed by the next at once, should it fail.
    pub fn hurry(&mut self) {
        self.0.hurry();
    }

    /// The machine slept: the connection is no good, however it looks. A new
    /// one is made now.
    pub fn restart(&mut self) {
        self.0.restart();
    }
}

trait Chunks {
    /// `None` at the end. Safe to drop and call again.
    fn next_chunk(&mut self) -> impl Future<Output = Result<Option<Vec<u8>>>> + Send;
}

impl Chunks for Response {
    async fn next_chunk(&mut self) -> Result<Option<Vec<u8>>> {
        Ok(self.chunk().await.map_err(net)?.map(Vec::from))
    }
}

type Connecting<S> = Pin<Box<dyn Future<Output = Result<S>> + Send>>;
type Connect<S> = Box<dyn Fn() -> Connecting<S> + Send>;

/// Everything `next()` waits on is kept here, so dropping it loses nothing.
struct Reader<S> {
    connect: Connect<S>,
    state: State<S>,
    parser: Parser,
    ready: VecDeque<PlayerEvent>,
    /// The server's `retry:`.
    retry: Duration,
    /// Reconnects since the last settled connection.
    tries: usize,
    /// The next one does not wait if the one being made fails.
    hurried: bool,
}

enum State<S> {
    Open {
        source: S,
        since: Instant,
        quiet_at: Instant,
    },
    Waiting(Instant),
    Connecting(Connecting<S>),
}

impl<S> State<S> {
    fn open(source: S) -> Self {
        let since = Instant::now();
        Self::Open {
            source,
            since,
            quiet_at: since + QUIET,
        }
    }
}

impl<S: Chunks> Reader<S> {
    fn new(first: S, connect: Connect<S>) -> Self {
        Self {
            connect,
            state: State::open(first),
            parser: Parser::default(),
            ready: VecDeque::new(),
            retry: Duration::ZERO,
            tries: 0,
            hurried: false,
        }
    }

    async fn next(&mut self) -> Result<PlayerEvent> {
        loop {
            if let Some(event) = self.ready.pop_front() {
                return Ok(event);
            }
            match &mut self.state {
                State::Waiting(until) => {
                    sleep_until(*until).await;
                    self.state = State::Connecting((self.connect)());
                }
                State::Connecting(connecting) => match connecting.await {
                    Ok(source) => {
                        self.parser = Parser::default();
                        self.state = State::open(source);
                        self.hurried = false;
                    }
                    Err(err) => {
                        self.wait();
                        if std::mem::take(&mut self.hurried) {
                            self.hurry();
                        }
                        if !passes(&err) {
                            return Err(err);
                        }
                    }
                },
                State::Open {
                    source,
                    since,
                    quiet_at,
                } => {
                    let chunk = timeout_at(*quiet_at, source.next_chunk()).await;
                    let now = Instant::now();
                    if now - *since >= SETTLED {
                        self.tries = 0;
                    }
                    let frames = match chunk {
                        Ok(Ok(Some(bytes))) => self.parser.feed(&bytes),
                        // the end, a broken connection, or silence
                        _ => Err(TooLong),
                    };
                    match frames {
                        Ok(frames) => {
                            *quiet_at = now + QUIET;
                            self.retry = self.parser.retry.unwrap_or(self.retry);
                            self.ready.extend(frames.into_iter().filter_map(event));
                        }
                        Err(TooLong) => self.wait(),
                    }
                }
            }
        }
    }

    fn hurry(&mut self) {
        match &mut self.state {
            State::Waiting(until) => *until = Instant::now(),
            State::Connecting(_) => self.hurried = true,
            State::Open { .. } => {}
        }
    }

    fn restart(&mut self) {
        self.tries = 0;
        self.hurried = false;
        self.state = State::Waiting(Instant::now());
    }

    fn wait(&mut self) {
        let backoff = Duration::from_secs(BACKOFF[self.tries.min(BACKOFF.len() - 1)]);
        self.tries += 1;
        self.state = State::Waiting(Instant::now() + backoff.max(self.retry.min(RETRY_MAX)));
    }
}

/// The server or the network is away for now.
fn passes(err: &ApiError) -> bool {
    match err {
        ApiError::Connect(_) | ApiError::Net(_) | ApiError::PlayerServer(_) => true,
        ApiError::Http(status, _) => *status >= 500 || matches!(status, 408 | 429),
        _ => false,
    }
}

/// `None` for an event this version does not know.
fn event(frame: Frame) -> Option<PlayerEvent> {
    let data = frame.data.as_str();
    match frame.event.as_str() {
        "hello" => Some(PlayerEvent::Hello),
        "devices" => serde_json::from_str(data).ok().map(PlayerEvent::Devices),
        "queue" => serde_json::from_str(data).ok().map(PlayerEvent::Queue),
        "command" => serde_json::from_str::<CommandWire>(data)
            .ok()?
            .into_event()
            .map(PlayerEvent::Command),
        _ => None,
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
struct Frame {
    event: String,
    data: String,
}

/// A frame past [`FRAME_MAX`].
#[derive(Debug)]
struct TooLong;

/// The `text/event-stream` format (WHATWG HTML, 9.2.6), without event ids.
#[derive(Default)]
struct Parser {
    line: Vec<u8>,
    /// The last byte was a CR: an LF right after it ends no second line.
    after_cr: bool,
    past_first_line: bool,
    event: String,
    data: Option<String>,
    retry: Option<Duration>,
}

impl Parser {
    fn feed(&mut self, bytes: &[u8]) -> Result<Vec<Frame>, TooLong> {
        let mut frames = Vec::new();
        for &byte in bytes {
            let after_cr = std::mem::replace(&mut self.after_cr, byte == b'\r');
            match byte {
                b'\n' if after_cr => {}
                b'\n' | b'\r' => frames.extend(self.end_line()),
                _ => self.line.push(byte),
            }
        }
        let held = self.line.len() + self.data.as_ref().map_or(0, String::len);
        if held > FRAME_MAX {
            Err(TooLong)
        } else {
            Ok(frames)
        }
    }

    /// An empty line ends a frame.
    fn end_line(&mut self) -> Option<Frame> {
        let line = std::mem::take(&mut self.line);
        let line = String::from_utf8_lossy(&line);
        let mut line = &*line;
        if !std::mem::replace(&mut self.past_first_line, true) {
            line = line.strip_prefix('\u{feff}').unwrap_or(line);
        }
        if line.is_empty() {
            let event = std::mem::take(&mut self.event);
            return self.data.take().map(|data| Frame { event, data });
        }
        let (field, value) = line.split_once(':').unwrap_or((line, ""));
        let value = value.strip_prefix(' ').unwrap_or(value);
        match field {
            "event" => self.event = value.into(),
            "data" => match &mut self.data {
                Some(data) => {
                    data.push('\n');
                    data.push_str(value);
                }
                None => self.data = Some(value.into()),
            },
            "retry" => self.retry = value.parse().ok().map(Duration::from_millis).or(self.retry),
            // a comment (no field name), an id, or a field to ignore
            _ => {}
        }
        None
    }
}
