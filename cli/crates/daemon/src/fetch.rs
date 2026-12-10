//! A track's original file, read over HTTP ranges as it plays.
//!
//! [`NetReader`] is what the decode thread reads. A task on the runtime (the
//! pump) holds the response and passes its chunks over a short channel, so a
//! full or paused deck stops the download.
//!
//! A reader has one response open at most, and [`Streams`] caps all of them:
//! a decoder that looks at the end of the file first closes the start.
//!
//! When the stream breaks off or goes quiet, the pump asks again from the byte
//! it reached and checks that the file is still the same one. After
//! [`Tuning::give_up`] without a byte it stops, and [`NetState::failure`] says
//! why: the early end of the audio that follows is not the end of the track.

use std::io::{self, Read, Seek, SeekFrom};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use bytes::{Buf, Bytes};
use tagave_api::{ApiError, Client, Response, StreamFormat};
use tagave_engine::MediaSource;
use tokio::runtime::Handle;
use tokio::sync::{Semaphore, SemaphorePermit, mpsc, oneshot};
use tokio::task::AbortHandle;
use tokio::time::{sleep, timeout};

use crate::cancel::Cancel;
use crate::errors::{Verdict, verdict};

/// How patient the network code is. Tests shorten it.
#[derive(Clone, Copy, Debug)]
pub struct Tuning {
    /// Ask again when nothing came for this long.
    pub stall: Duration,
    /// Stop when nothing came for this long, requests included.
    pub give_up: Duration,
    /// The wait before the second request; it doubles up to 5 s.
    pub backoff: Duration,
    /// How long quitting may wait for the play events to go out.
    pub flush: Duration,
    /// How often the server is told what this device does.
    pub heartbeat: Duration,
    /// How long a device may take to start what it was handed.
    pub respond: Duration,
    /// The wait before a new place is saved: changes come in bursts.
    pub save: Duration,
    /// How long a short call may take.
    pub call: Duration,
    /// The same where the server looks every album of a queue up.
    pub lookup: Duration,
    /// The first wait while the server is away; then 2, 4, 8, 16 and 30 times
    /// this. The event stream's own waits are always in seconds.
    pub reconnect: Duration,
}

impl Default for Tuning {
    fn default() -> Self {
        Self {
            stall: Duration::from_secs(10),
            give_up: Duration::from_secs(45),
            backoff: Duration::from_millis(500),
            flush: Duration::from_secs(2),
            heartbeat: Duration::from_secs(5),
            respond: Duration::from_secs(5),
            save: Duration::from_millis(800),
            call: Duration::from_secs(10),
            lookup: Duration::from_secs(30),
            reconnect: Duration::from_secs(1),
        }
    }
}

impl Tuning {
    /// Waits before try `tries + 1`; false when it is time to stop.
    pub(crate) async fn again(&self, tries: &mut u32, progress: Instant) -> bool {
        if progress.elapsed() >= self.give_up {
            return false;
        }
        self.pause(tries).await;
        true
    }

    pub(crate) async fn pause(&self, tries: &mut u32) {
        let wait = self.backoff * 2u32.pow((*tries).min(10));
        *tries += 1;
        sleep(wait.min(Duration::from_secs(5))).await;
    }

    /// The wait after one more call that found the server away.
    pub(crate) fn away(&self, tries: &mut usize) -> Duration {
        let steps = [1, 2, 4, 8, 16, 30];
        let wait = self.reconnect * steps[(*tries).min(steps.len() - 1)];
        *tries += 1;
        wait
    }
}

/// The audio responses the daemon may have open: the track that plays and the
/// next one. tagave gives a person four for all their devices. Two also leave
/// room in the connection's HTTP/2 window when nobody reads them.
#[derive(Clone)]
pub(crate) struct Streams(Arc<Semaphore>);

impl Default for Streams {
    fn default() -> Self {
        Self(Arc::new(Semaphore::new(2)))
    }
}

impl Streams {
    /// Held for as long as the response is.
    pub async fn one(&self) -> Option<SemaphorePermit<'_>> {
        // it is never closed
        self.0.acquire().await.ok()
    }
}

/// Chunks between the pump and the reader.
const CHUNKS: usize = 4;
/// The start of the file is kept: every probe goes back to it.
const HEAD: usize = 64 * 1024;
/// A jump ahead this short is read through instead of asked for.
const SKIP: u64 = 128 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Failure {
    /// The file on the server is another one than at the start.
    Changed,
    /// No length: this answer cannot be played while it loads.
    NoLength,
    Api(ApiError),
}

/// What tells one version of a file from another.
#[derive(Clone, Debug, Hash, PartialEq, Eq)]
pub(crate) struct Meta {
    len: u64,
    etag: Option<Vec<u8>>,
    modified: Option<Vec<u8>>,
}

impl Meta {
    /// `None` without a length, or when the range is not the one asked for.
    pub fn of(response: &Response, from: u64) -> Option<Self> {
        let header = |name: &str| response.headers().get(name).map(|value| value.as_bytes());
        let len = if response.status().as_u16() == 206 {
            let range = std::str::from_utf8(header("content-range")?).ok()?;
            let (range, len) = range.strip_prefix("bytes ")?.split_once('/')?;
            let first = range.split_once('-')?.0;
            (first.parse() == Ok(from)).then_some(())?;
            len.parse().ok()?
        } else {
            let len = std::str::from_utf8(header("content-length")?).ok()?;
            len.parse().ok()?
        };
        let (etag, modified) = Self::tags(response);
        Some(Self {
            len,
            etag,
            modified,
        })
    }

    /// The ETag and the time, whatever the length.
    pub fn tags(response: &Response) -> (Option<Vec<u8>>, Option<Vec<u8>>) {
        let header = |name: &str| response.headers().get(name).map(|value| value.as_bytes());
        (
            // a proxy that compresses weakens the tag
            header("etag").map(|tag| tag.strip_prefix(b"W/").unwrap_or(tag).to_vec()),
            header("last-modified").map(<[u8]>::to_vec),
        )
    }

    fn same_file(&self, now: &Self) -> bool {
        let same = |a: &Option<Vec<u8>>, b: &Option<Vec<u8>>| a.is_none() || b.is_none() || a == b;
        self.len == now.len && same(&self.etag, &now.etag) && same(&self.modified, &now.modified)
    }
}

#[derive(Default)]
struct Progress {
    /// Since when the decode thread hangs in a read.
    waiting: Option<Instant>,
    failure: Option<Failure>,
    /// The decoder has read to here, and the file ends there.
    at: u64,
    len: u64,
}

/// What the player sees of a reader.
#[derive(Default)]
pub(crate) struct NetState(Mutex<Progress>);

impl NetState {
    fn lock(&self) -> MutexGuard<'_, Progress> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Why the stream ended early. It stays failed: load the track again.
    pub fn failure(&self) -> Option<Failure> {
        self.lock().failure.clone()
    }

    /// Fails the reader, so that its decode thread ends.
    pub fn close(&self) {
        self.lock().failure.get_or_insert(Failure::Changed);
    }

    /// The decoder has read the file's last byte.
    pub fn at_end(&self) -> bool {
        let progress = self.lock();
        progress.at >= progress.len
    }

    /// The decode thread waits for the network and answers no seek.
    pub fn stalled(&self) -> bool {
        let waiting = self.lock().waiting;
        waiting.is_some_and(|since| since.elapsed() > Duration::from_secs(1))
    }
}

#[derive(Clone)]
struct Pump {
    client: Client,
    streams: Streams,
    track_id: String,
    tuning: Tuning,
    state: Arc<NetState>,
}

type First = oneshot::Sender<Result<Meta, Failure>>;

impl Pump {
    /// Sends the file from byte `at` to its end. `known` is the file it must
    /// be; without it, `first` gets the one found.
    async fn run(
        self,
        at: u64,
        known: Option<Meta>,
        first: Option<First>,
        to: mpsc::Sender<Bytes>,
    ) {
        if let Err(failure) = self.send(at, known, first, &to).await {
            self.state.lock().failure = Some(failure);
        }
        // only now does the reader see the end
        drop(to);
    }

    async fn send(
        &self,
        mut at: u64,
        mut known: Option<Meta>,
        mut first: Option<First>,
        to: &mpsc::Sender<Bytes>,
    ) -> Result<(), Failure> {
        let stall = self.tuning.stall;
        let quiet = || ApiError::Net("the audio stopped coming".into());
        // before `response`, so it goes after it
        let _one = self.streams.one().await;
        let mut progress = Instant::now();
        let mut tries = 0;
        loop {
            let request =
                self.client
                    .stream(&self.track_id, StreamFormat::Original, Some((at, None)));
            let err = match timeout(stall, request).await {
                Err(_) => quiet(),
                Ok(Err(err)) => err,
                Ok(Ok(mut response)) => {
                    let Some(meta) = Meta::of(&response, at) else {
                        return fail(&mut first, Failure::NoLength);
                    };
                    let len = meta.len;
                    match &known {
                        Some(known) if !known.same_file(&meta) => {
                            return fail(&mut first, Failure::Changed);
                        }
                        Some(_) => {}
                        None => known = Some(meta.clone()),
                    }
                    if let Some(first) = first.take() {
                        let _ = first.send(Ok(meta));
                    }
                    // a server without ranges sends the whole file
                    let mut skip = if response.status().as_u16() == 206 {
                        0
                    } else {
                        at
                    };
                    loop {
                        let mut chunk = match timeout(stall, response.chunk()).await {
                            Ok(Ok(Some(chunk))) => chunk,
                            Ok(_) if at >= len => return Ok(()),
                            _ => break quiet(),
                        };
                        let skipped = skip.min(chunk.len() as u64);
                        skip -= skipped;
                        chunk.advance(skipped as usize);
                        chunk.truncate(usize::try_from(len - at).unwrap_or(usize::MAX));
                        if chunk.is_empty() {
                            continue;
                        }
                        // only bytes past the cursor are progress (the time
                        // is set after the send): a replayed start would keep
                        // a broken stream alive for ever
                        tries = 0;
                        at += chunk.len() as u64;
                        // as long as the deck is full or paused
                        if to.send(chunk).await.is_err() || at >= len {
                            return Ok(());
                        }
                        progress = Instant::now();
                    }
                }
            };
            if verdict(&err) != Verdict::Retry || !self.tuning.again(&mut tries, progress).await {
                return fail(&mut first, Failure::Api(err));
            }
        }
    }
}

fn fail(first: &mut Option<First>, failure: Failure) -> Result<(), Failure> {
    if let Some(first) = first.take() {
        let _ = first.send(Err(failure.clone()));
    }
    Err(failure)
}

fn failed() -> io::Error {
    io::Error::other("the audio stream failed")
}

/// An open response, from the reader's side.
struct Link {
    chunks: mpsc::Receiver<Bytes>,
    chunk: Bytes,
    /// The byte `chunk` starts at.
    at: u64,
    pump: AbortHandle,
}

impl Drop for Link {
    fn drop(&mut self) {
        self.pump.abort();
    }
}

pub(crate) struct NetReader {
    rt: Handle,
    pump: Pump,
    cancel: Cancel,
    meta: Meta,
    head: Vec<u8>,
    pos: u64,
    link: Option<Link>,
}

impl NetReader {
    /// Asks for the file and waits for the answer's headers. From a thread
    /// outside the runtime. `None` when cancelled.
    pub fn open(
        rt: &Handle,
        (client, streams): (&Client, &Streams),
        track_id: &str,
        tuning: Tuning,
        cancel: &Cancel,
    ) -> Option<Result<Self, Failure>> {
        let pump = Pump {
            client: client.clone(),
            streams: streams.clone(),
            track_id: track_id.into(),
            tuning,
            state: Arc::default(),
        };
        let (first, meta) = oneshot::channel();
        let link = link(rt, cancel, &pump, 0, None, Some(first))?;
        let reader = |meta: Meta| {
            pump.state.lock().len = meta.len;
            Self {
                rt: rt.clone(),
                pump,
                cancel: cancel.clone(),
                meta,
                head: Vec::new(),
                pos: 0,
                link: Some(link),
            }
        };
        Some(meta.blocking_recv().ok()?.map(reader))
    }

    pub fn state(&self) -> Arc<NetState> {
        self.pump.state.clone()
    }

    /// The link at `self.pos`, with a chunk that is not empty.
    fn fill(&mut self) -> io::Result<&mut Link> {
        let pos = self.pos;
        let reachable = |link: &Link| (link.at..=link.at + SKIP).contains(&pos);
        let link = match self.link.take().filter(reachable) {
            Some(link) => link,
            // the decoder tries a failed read again in its own ways
            None if self.pump.state.failure().is_some() => return Err(failed()),
            None => {
                let known = Some(self.meta.clone());
                link(&self.rt, &self.cancel, &self.pump, pos, known, None).ok_or_else(failed)?
            }
        };
        let link = self.link.insert(link);
        loop {
            let ahead = (pos - link.at).min(link.chunk.len() as u64);
            link.chunk.advance(ahead as usize);
            link.at += ahead;
            if !link.chunk.is_empty() {
                return Ok(link);
            }
            self.pump.state.lock().waiting = Some(Instant::now());
            let chunk = link.chunks.blocking_recv();
            self.pump.state.lock().waiting = None;
            link.chunk = chunk.ok_or_else(failed)?;
            if link.at == self.head.len() as u64 && self.head.len() < HEAD {
                self.head.extend_from_slice(&link.chunk);
            }
        }
    }
}

/// Asks for the file from byte `at`. `None` when cancelled.
fn link(
    rt: &Handle,
    cancel: &Cancel,
    pump: &Pump,
    at: u64,
    known: Option<Meta>,
    first: Option<First>,
) -> Option<Link> {
    let (to, chunks) = mpsc::channel(CHUNKS);
    let pump = cancel.start(rt, pump.clone().run(at, known, first, to))?;
    Some(Link {
        chunks,
        chunk: Bytes::new(),
        at,
        pump,
    })
}

impl Read for NetReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() || self.pos >= self.meta.len {
            return Ok(0);
        }
        let pos = self.pos;
        let n = match self.head.get(pos as usize..) {
            Some(head) if !head.is_empty() => {
                let n = head.len().min(buf.len());
                buf[..n].copy_from_slice(&head[..n]);
                n
            }
            _ => {
                let link = self.fill()?;
                let n = link.chunk.len().min(buf.len());
                link.chunk.copy_to_slice(&mut buf[..n]);
                link.at += n as u64;
                n
            }
        };
        self.pos = pos + n as u64;
        self.pump.state.lock().at = self.pos;
        Ok(n)
    }
}

impl Seek for NetReader {
    fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
        let to = match to {
            SeekFrom::Start(to) => Some(to),
            SeekFrom::End(by) => self.meta.len.checked_add_signed(by),
            SeekFrom::Current(by) => self.pos.checked_add_signed(by),
        };
        self.pos = to.ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))?;
        Ok(self.pos)
    }
}

impl MediaSource for NetReader {
    fn is_seekable(&self) -> bool {
        true
    }

    fn byte_len(&self) -> Option<u64> {
        Some(self.meta.len)
    }
}
