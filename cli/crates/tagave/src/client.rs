//! Talks to the daemon over its socket, and starts it when it is not there.

use std::fs::{File, TryLockError};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::process::{Child, Stdio};
use std::time::{Duration, Instant};

use serde_json::Value;
use tagave_daemon::{DaemonError, paths};
use tagave_proto::{Command, ConfigGetArgs, Empty, ErrorBody, ErrorCode, Reply, Request};

use crate::out::{Failure, Waiting};

/// How long the daemon may take to start, or to give way to the next one.
const START: Duration = Duration::from_secs(2);
const POLL: Duration = Duration::from_millis(10);
/// How long one that quits may take. Its last requests get 2 s.
const END: Duration = Duration::from_secs(3);
/// For the first answer of a daemon that took the connection.
const HELLO: Duration = Duration::from_secs(10);
/// For any answer. `play` can take 36 s here and 35 s on another device, after
/// its look-ups; a keychain prompt waits for the person.
const ANSWER: Duration = Duration::from_secs(180);
/// How long an answer takes before the label shows.
const SLOW: Duration = Duration::from_secs(1);

/// More files than a shell or a script leaves open.
const FILES: i32 = 1024;

const NOT_STARTED: &str = "The player did not start";

/// A connection that the daemon has answered on.
pub struct Client {
    stream: BufReader<UnixStream>,
    id: u64,
    /// Never writes `waiting…`: the screen is up.
    quiet: bool,
}

impl Client {
    /// [`Client::connect`], for the screen: nothing on stderr.
    pub fn connect_quietly() -> Result<Self, Failure> {
        match Self::find(true)? {
            Some(client) => Ok(client),
            None => Self::start(true),
        }
    }

    /// [`Client::running`], for the screen: nothing on stderr.
    pub fn running_quietly() -> Result<Option<Self>, Failure> {
        Self::find(true)
    }

    /// Starts the daemon when it is not running. Commands at the same moment
    /// may both start one: the second gives up, and its client finds the
    /// first. A daemon that is stopping is waited for, and then replaced.
    pub fn connect() -> Result<Self, Failure> {
        match Self::running()? {
            Some(client) => Ok(client),
            None => Self::start(false),
        }
    }

    fn start(quiet: bool) -> Result<Self, Failure> {
        let deadline = Instant::now() + START;
        let mut starting: Option<Starting> = None;
        loop {
            if starting.is_some()
                && let Some(client) = Self::find(quiet)?
            {
                return Ok(client);
            }
            match &mut starting {
                None => starting = Some(Starting::new()?),
                Some(daemon) => match daemon.ended()? {
                    None => {}
                    // another has the lock: its socket comes, or the lock goes
                    Some(why) if why.code == DaemonError::AlreadyRunning.exit_code() => {
                        starting = None;
                    }
                    Some(why) => return Err(why),
                },
            }
            if Instant::now() > deadline {
                return Err(Failure::new(NOT_STARTED));
            }
            std::thread::sleep(POLL);
        }
    }

    /// The daemon that runs now. One that is stopping does not count.
    pub fn running() -> Result<Option<Self>, Failure> {
        Self::find(false)
    }

    fn find(quiet: bool) -> Result<Option<Self>, Failure> {
        let socket = paths().socket;
        if let Some(why) = tagave_daemon::socket_too_long(&socket) {
            return Err(Failure::new(why));
        }
        let stream = match UnixStream::connect(&socket) {
            Ok(stream) => stream,
            Err(err) => {
                return match err.kind() {
                    io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused => Ok(None),
                    _ => Err(Failure::new(format!("{}: {err}", socket.display()))),
                };
            }
        };
        let mut client = Self {
            stream: BufReader::new(stream),
            id: 0,
            quiet,
        };
        // A daemon that is stopping does not answer this. So a command is sent
        // only once, and never again after it may have been done.
        let hello = Command::ConfigGet(ConfigGetArgs { key: "name".into() });
        match client.ask(&hello, HELLO)? {
            Some(Ok(_)) => Ok(Some(client)),
            Some(Err(err)) => Err(err.into()),
            None => Ok(None),
        }
    }

    /// The command's data; null when it has none.
    pub fn call(&mut self, command: &Command) -> Result<Value, ErrorBody> {
        let failed = |why: &str| Err(ErrorBody::new(ErrorCode::Unknown, why));
        match self.ask(command, ANSWER) {
            Ok(Some(answer)) => answer,
            Ok(None) => failed("The player stopped"),
            Err(failure) => failed(&failure.text),
        }
    }

    /// Stops the daemon, and waits until the next one can start.
    pub fn quit(mut self) -> Result<(), Failure> {
        self.call(&Command::Quit(Empty {}))?;
        while self.line(Some(HELLO))?.is_some() {}
        wait_for("lock");
        Ok(())
    }

    /// `None` when the daemon closed the connection instead.
    fn ask(
        &mut self,
        command: &Command,
        limit: Duration,
    ) -> Result<Option<Result<Value, ErrorBody>>, Failure> {
        self.id += 1;
        let request = serde_json::to_string(&Request::new(self.id, command));
        let request = request.expect("protocol types always serialise") + "\n";
        if self.stream.get_mut().write_all(request.as_bytes()).is_err() {
            return Ok(None);
        }
        let Some(line) = self.line(Some(limit))? else {
            return Ok(None);
        };
        let reply: Reply = serde_json::from_str(&line)
            .map_err(|err| Failure::new(format!("The player's answer: {err}")))?;
        Ok(Some(match reply.error {
            Some(err) => Err(err),
            None => Ok(reply.data.unwrap_or_default()),
        }))
    }

    /// The next line; `None` when the daemon closed the connection. With a
    /// limit it is an answer, and a slow one shows a label.
    pub fn line(&mut self, limit: Option<Duration>) -> Result<Option<String>, Failure> {
        let start = Instant::now();
        let mut label = None;
        let mut buf = Vec::new();
        loop {
            let wait =
                limit.map(|limit| read_wait(self.quiet, label.is_some(), start.elapsed(), limit));
            let _ = self.stream.get_ref().set_read_timeout(wait);
            match self.stream.read_until(b'\n', &mut buf) {
                Ok(_) if buf.ends_with(b"\n") => {
                    return Ok(Some(String::from_utf8_lossy(&buf).into_owned()));
                }
                // macOS and Linux both call it this
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    if limit.is_some_and(|limit| start.elapsed() >= limit) {
                        return Err(Failure::new("The player does not answer"));
                    }
                    if start.elapsed() >= SLOW && !self.quiet {
                        label.get_or_insert_with(Waiting::show);
                    }
                }
                Ok(_) | Err(_) => return Ok(None),
            }
        }
    }
}

/// How long one read of an answer may block: until the label is due, then
/// until the limit. A quiet client never shows the label, so it waits for
/// the limit from the start.
fn read_wait(quiet: bool, labelled: bool, elapsed: Duration, limit: Duration) -> Duration {
    let until = if quiet || labelled { limit } else { SLOW };
    until.saturating_sub(elapsed).max(POLL)
}

/// `tagave daemon --detach`.
pub fn detach() -> Result<(), Failure> {
    if Client::running()?.is_some() {
        return Err(DaemonError::AlreadyRunning.into());
    }
    Client::start(false).map(drop)
}

/// Waits until the daemon that was told to quit has sent its last requests.
pub fn wait_for_end() {
    wait_for("alive");
}

/// Waits, but not for long, until no daemon holds this lock (`socket.rs` in
/// `tagave-daemon`).
fn wait_for(lock: &str) {
    let Ok(file) = File::open(paths().socket.with_extension(lock)) else {
        return;
    };
    let deadline = Instant::now() + END;
    while matches!(file.try_lock(), Err(TryLockError::WouldBlock)) && Instant::now() < deadline {
        std::thread::sleep(POLL);
    }
}

impl From<DaemonError> for Failure {
    fn from(err: DaemonError) -> Self {
        Self {
            code: err.exit_code(),
            ..Self::new(err.to_string())
        }
    }
}

/// A daemon that was just started. It has a session of its own, so closing the
/// terminal does not end it.
struct Starting(Child);

impl Starting {
    fn new() -> Result<Self, Failure> {
        let failed = |err: io::Error| Failure::new(format!("{NOT_STARTED}: {err}"));
        let mut daemon = std::process::Command::new(std::env::current_exe().map_err(failed)?);
        daemon
            .arg("daemon")
            .current_dir("/")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            // why it ended
            .stderr(Stdio::piped());
        // SAFETY: both only make system calls
        unsafe {
            daemon.pre_exec(|| {
                libc::setsid();
                // a script's other files, such as a lock: not the daemon's
                for fd in 3..FILES {
                    libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
                }
                Ok(())
            });
        }
        Ok(Self(daemon.spawn().map_err(failed)?))
    }

    /// Why it ended; `None` while it lives.
    fn ended(&mut self) -> Result<Option<Failure>, Failure> {
        let status = self.0.try_wait();
        let Some(status) = status.map_err(|err| Failure::new(err.to_string()))? else {
            return Ok(None);
        };
        let mut text = String::new();
        if let Some(stderr) = &mut self.0.stderr {
            let _ = stderr.read_to_string(&mut text);
        }
        let text = match text.trim() {
            "" => NOT_STARTED,
            text => text,
        };
        Ok(Some(Failure {
            code: status.code().filter(|code| *code != 0).unwrap_or(1),
            ..Failure::new(text)
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_quiet_wait_sleeps_until_the_limit() {
        let limit = Duration::from_secs(180);
        let late = Duration::from_secs(5);
        // no label to show: no reason to wake at SLOW, nor every POLL after it
        assert_eq!(read_wait(true, false, late, limit), limit - late);
        assert_eq!(read_wait(true, false, Duration::ZERO, limit), limit);
    }

    #[test]
    fn a_shown_wait_wakes_for_the_label_then_the_limit() {
        let limit = Duration::from_secs(180);
        assert_eq!(read_wait(false, false, Duration::ZERO, limit), SLOW);
        assert_eq!(
            read_wait(false, true, Duration::from_secs(5), limit),
            limit - Duration::from_secs(5)
        );
        assert_eq!(read_wait(false, true, limit, limit), POLL);
    }
}
