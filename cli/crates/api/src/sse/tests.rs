use std::sync::{Arc, Mutex};

use super::*;

fn frames(input: &[&[u8]]) -> (Vec<Frame>, Option<Duration>) {
    let mut parser = Parser::default();
    let frames = input
        .iter()
        .flat_map(|chunk| parser.feed(chunk).unwrap())
        .collect();
    (frames, parser.retry)
}

fn frame(event: &str, data: &str) -> Frame {
    Frame {
        event: event.into(),
        data: data.into(),
    }
}

#[test]
fn every_split_and_line_ending_reads_alike() {
    let text = "\u{feff}retry: 1500\n\n: ping\n\nevent: a\ndata: ü\ndata:two\nid: 1\n\ndata\n\nevent: empty\n\n";
    let expected = (
        vec![frame("a", "ü\ntwo"), frame("", "")],
        Some(Duration::from_millis(1500)),
    );
    for ending in ["\n", "\r\n", "\r"] {
        let bytes = text.replace('\n', ending).into_bytes();
        for at in 0..bytes.len() {
            assert_eq!(
                frames(&[&bytes[..at], &bytes[at..]]),
                expected,
                "{ending:?} at {at}"
            );
        }
        let single: Vec<&[u8]> = bytes.chunks(1).collect();
        assert_eq!(frames(&single), expected);
    }
}

#[test]
fn a_frame_that_never_ends_is_refused() {
    let mut parser = Parser::default();
    let line = [b'x'; 64 * 1024];
    assert!((0..1000).any(|_| parser.feed(&line).is_err()));
    let mut parser = Parser::default();
    let line = format!("data: {}\n", "x".repeat(64 * 1024));
    assert!((0..1000).any(|_| parser.feed(line.as_bytes()).is_err()));
}

/// One connection: its chunks, then the end of the stream or silence.
struct Script {
    chunks: Vec<&'static str>,
    silent: bool,
}

impl Chunks for Script {
    async fn next_chunk(&mut self) -> Result<Option<Vec<u8>>> {
        if !self.chunks.is_empty() {
            return Ok(Some(self.chunks.remove(0).into()));
        }
        if self.silent {
            std::future::pending::<()>().await;
        }
        Ok(None)
    }
}

const HELLO: &str = "event: hello\ndata: {}\n\n";

fn connection(chunks: &[&'static str], silent: bool) -> Result<Script> {
    Ok(Script {
        chunks: chunks.to_vec(),
        silent,
    })
}

type Seen = Arc<Mutex<Vec<u64>>>;

/// A reader whose reconnects get these answers in turn, and the second each
/// reconnect came at.
fn reader(first: Result<Script>, mut then: Vec<Result<Script>>) -> (Reader<Script>, Seen) {
    then.reverse();
    let seen = Seen::default();
    let (at, start, then) = (seen.clone(), Instant::now(), Mutex::new(then));
    let connect = move || -> Connecting<Script> {
        at.lock().unwrap().push(start.elapsed().as_secs());
        let next = then.lock().unwrap().pop().expect("one reconnect too many");
        Box::pin(async move { next })
    };
    (Reader::new(first.unwrap(), Box::new(connect)), seen)
}

#[tokio::test(start_paused = true)]
async fn reconnects_after_the_end_no_sooner_than_retry_says() {
    let (mut events, seen) = reader(
        connection(&["retry: 7000\n\n", HELLO], false),
        vec![connection(&[HELLO], true)],
    );
    assert_eq!(events.next().await, Ok(PlayerEvent::Hello));
    assert_eq!(events.next().await, Ok(PlayerEvent::Hello));
    assert_eq!(*seen.lock().unwrap(), [7]);
}

#[tokio::test(start_paused = true)]
async fn backs_off_while_the_server_is_away() {
    let away = || Err(ApiError::Net("refused".into()));
    let mut then: Vec<_> = (0..6).map(|_| away()).collect();
    then.push(Err(ApiError::Http(503, String::new())));
    then.push(connection(&[HELLO], true));
    let (mut events, seen) = reader(connection(&[], false), then);
    assert_eq!(events.next().await, Ok(PlayerEvent::Hello));
    // 1, 2, 4, 8, 16, 30, 30, 30 s apart
    assert_eq!(*seen.lock().unwrap(), [1, 3, 7, 15, 31, 61, 91, 121]);
}

#[tokio::test(start_paused = true)]
async fn a_frame_cut_off_by_the_end_is_dropped() {
    let (mut events, _) = reader(
        connection(&["event: queue\ndata: {\"dev"], false),
        vec![connection(&[HELLO], true)],
    );
    assert_eq!(events.next().await, Ok(PlayerEvent::Hello));
}

/// The server pings every 15 s. The silence is counted even when the caller
/// drops `next()` every second, as a `select!` loop does.
#[tokio::test(start_paused = true)]
async fn a_silent_connection_is_replaced() {
    let (mut events, seen) = reader(connection(&[HELLO], true), vec![connection(&[HELLO], true)]);
    assert_eq!(events.next().await, Ok(PlayerEvent::Hello));
    let mut tries = 0;
    while tokio::time::timeout(Duration::from_secs(1), events.next())
        .await
        .is_err()
    {
        tries += 1;
        assert!(tries < 100);
    }
    assert_eq!(*seen.lock().unwrap(), [QUIET.as_secs() + 1]);
}

#[tokio::test(start_paused = true)]
async fn a_signed_out_terminal_hears_it() {
    let (mut events, seen) = reader(
        connection(&[HELLO], false),
        vec![Err(ApiError::Unauthorized)],
    );
    assert_eq!(events.next().await, Ok(PlayerEvent::Hello));
    assert_eq!(events.next().await, Err(ApiError::Unauthorized));
    assert_eq!(*seen.lock().unwrap(), [1]);
}

#[tokio::test(start_paused = true)]
async fn a_reconnect_can_be_hurried() {
    let away = || Err(ApiError::Net("refused".into()));
    let then = vec![away(), away(), away(), connection(&[HELLO], true)];
    let (mut events, seen) = reader(connection(&[], false), then);
    // the fourth try would come at 15 s
    let early = tokio::time::timeout(Duration::from_secs(8), events.next()).await;
    assert!(early.is_err());
    events.hurry();
    assert_eq!(events.next().await, Ok(PlayerEvent::Hello));
    assert_eq!(*seen.lock().unwrap(), [1, 3, 7, 8]);
}

/// The machine slept: what looks open is dead, and so is what was tried.
#[tokio::test(start_paused = true)]
async fn a_restart_connects_at_once_from_any_state() {
    let away = || Err(ApiError::Net("refused".into()));
    let cut = connection(&[HELLO, "event: queue\ndata: {\"dev"], true);
    let then = vec![
        connection(&[HELLO], false),
        away(),
        away(),
        away(),
        connection(&[HELLO], true),
    ];
    let (mut events, seen) = reader(cut, then);
    assert_eq!(events.next().await, Ok(PlayerEvent::Hello));
    let quiet = tokio::time::timeout(Duration::from_secs(5), events.next()).await;
    assert!(quiet.is_err());
    events.restart();
    assert_eq!(events.next().await, Ok(PlayerEvent::Hello));
    // tries at 6, 8 and 12 s, and one that would come at 20 s
    let early = tokio::time::timeout(Duration::from_secs(10), events.next()).await;
    assert!(early.is_err());
    events.restart();
    assert_eq!(events.next().await, Ok(PlayerEvent::Hello));
    assert_eq!(*seen.lock().unwrap(), [5, 6, 8, 12, 15]);
}

/// The network changed while a reconnect hung.
#[tokio::test(start_paused = true)]
async fn a_hurry_during_a_reconnect_counts_once_it_fails() {
    let tries = Arc::new(Mutex::new(Vec::new()));
    let (seen, start) = (tries.clone(), Instant::now());
    let connect = move || -> Connecting<Script> {
        seen.lock().unwrap().push(start.elapsed().as_secs());
        Box::pin(async move {
            tokio::time::sleep(Duration::from_secs(10)).await;
            Err(ApiError::Net("timed out".into()))
        })
    };
    let first = connection(&[], false).unwrap();
    let mut events = Reader::new(first, Box::new(connect));
    let early = tokio::time::timeout(Duration::from_secs(5), events.next()).await;
    assert!(early.is_err());
    events.hurry();
    let late = tokio::time::timeout(Duration::from_secs(25), events.next()).await;
    assert!(late.is_err());
    // at once after the first one, and after 4 s again
    assert_eq!(*tries.lock().unwrap(), [1, 11, 25]);
}
