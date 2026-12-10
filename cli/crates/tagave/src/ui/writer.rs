//! What goes to the terminal. A thread writes it in small pieces and never
//! waits inside a write, so a terminal that is slow, or does not read at all,
//! holds up neither the keys nor the way out.

use std::ffi::CStr;
use std::fs::File;
use std::io::{self, Write};
use std::os::fd::{AsFd, AsRawFd};
use std::os::unix::fs::OpenOptionsExt;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Condvar, Mutex, MutexGuard, OnceLock, PoisonError, TryLockError};
use std::thread;
use std::time::{Duration, Instant};

use super::{Msg, art};

/// Bytes in one write.
const PIECE: usize = 4096;
/// The same on a line whose writes can wait: what fits when it has room.
const SMALL_PIECE: usize = 256;
/// Between two looks at a terminal that is full.
const FULL: Duration = Duration::from_millis(1);
/// How long leaving waits for the thread's last write, for the terminal to
/// read, and once more after what it did not read was dropped.
const LAST_PIECE: Duration = Duration::from_millis(100);
const LAST_READ: Duration = Duration::from_millis(300);
const LAST_WORDS: Duration = Duration::from_millis(100);
/// Ends a sequence or string that was cut off anywhere.
const ABORT: &[u8] = b"\x18\x1b\\";

/// The screen is up, and the thread may write.
static UP: AtomicBool = AtomicBool::new(false);
/// The kitty image on the screen, or on its way; 0 for none.
static IMAGE: AtomicU32 = AtomicU32::new(0);
static LINE: OnceLock<Line> = OnceLock::new();
static OUT: Mutex<Out> = Mutex::new(Out::new());
static MORE: Condvar = Condvar::new();

struct Line {
    file: File,
    /// Its writes never wait.
    free: bool,
}

/// What is still to be written.
struct Out {
    bytes: Vec<u8>,
    /// Written up to here.
    at: usize,
    /// Where the image in it begins.
    art: Option<usize>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Busy {
    No,
    Cells,
    /// An image is on its way, and can be broken off.
    Art,
}

impl Out {
    const fn new() -> Self {
        Self {
            bytes: Vec::new(),
            at: 0,
            art: None,
        }
    }
}

impl Line {
    /// The terminal opened once more: only then is not waiting ours alone,
    /// and not also the shell's.
    fn open() -> io::Result<Self> {
        let mut name = [0; 1024];
        // SAFETY: the buffer is ours, with its length
        let found = unsafe { libc::ttyname_r(1, name.as_mut_ptr(), name.len()) };
        if found == 0 {
            // SAFETY: ttyname_r ended it with a zero
            let name = unsafe { CStr::from_ptr(name.as_ptr()) };
            let flags = libc::O_NOCTTY | libc::O_NONBLOCK;
            let mut options = File::options();
            let options = options.write(true).custom_flags(flags);
            if let Ok(file) = options.open(&*name.to_string_lossy()) {
                return Ok(Self { file, free: true });
            }
        }
        let file = File::from(io::stdout().as_fd().try_clone_to_owned()?);
        Ok(Self { file, free: false })
    }

    /// Writes what fits; `WouldBlock` when nothing does.
    fn put(&self, bytes: &[u8]) -> io::Result<usize> {
        if !self.free && !self.ready(Duration::ZERO) {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let most = if self.free { PIECE } else { SMALL_PIECE };
        (&self.file).write(&bytes[..bytes.len().min(most)])
    }

    /// Whether the terminal has room, within `wait`.
    fn ready(&self, wait: Duration) -> bool {
        let mut poll = libc::pollfd {
            fd: self.file.as_raw_fd(),
            events: libc::POLLOUT,
            revents: 0,
        };
        // SAFETY: one pollfd of ours
        unsafe { libc::poll(&mut poll, 1, wait.as_millis() as i32) > 0 }
    }

    /// True when all of it was written in time.
    fn put_all(&self, mut bytes: &[u8], limit: Duration) -> bool {
        let until = Instant::now() + limit;
        while !bytes.is_empty() {
            match self.put(bytes) {
                Ok(n) => bytes = &bytes[n..],
                Err(err) if !later(&err) => return false,
                Err(_) if Instant::now() > until => return false,
                Err(_) => thread::sleep(FULL),
            }
        }
        true
    }
}

fn later(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
    )
}

fn out() -> MutexGuard<'static, Out> {
    OUT.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Starts the thread. It sends [`Msg::Written`] when everything is written,
/// and [`Msg::Closed`] when the terminal is gone.
pub fn start(tx: &Sender<Msg>) -> io::Result<()> {
    let line = Line::open()?;
    let line = LINE.get_or_init(|| line);
    UP.store(true, Ordering::Release);
    let to = tx.clone();
    super::spawn("tagave-screen", tx, move || write(line, &to));
    Ok(())
}

fn write(line: &Line, tx: &Sender<Msg>) {
    let mut out = out();
    loop {
        if !is_up() {
            return;
        }
        if out.bytes.is_empty() {
            out = MORE.wait(out).unwrap_or_else(PoisonError::into_inner);
            continue;
        }
        match line.put(&out.bytes[out.at..]) {
            Ok(n) => {
                out.at += n;
                if out.at == out.bytes.len() {
                    *out = Out::new();
                    if tx.send(Msg::Written).is_err() {
                        return;
                    }
                }
            }
            Err(err) if later(&err) => {
                drop(out);
                line.ready(Duration::from_millis(20));
                // some terminals say that there is room when there is none
                thread::sleep(FULL);
                out = self::out();
            }
            Err(_) => {
                let _ = tx.send(Msg::Closed);
                return;
            }
        }
    }
}

pub fn push(bytes: &[u8]) {
    out().bytes.extend_from_slice(bytes);
    MORE.notify_one();
}

/// An image, the last thing until [`Msg::Written`]. `kitty`: its number there.
pub fn push_art(bytes: &[u8], kitty: Option<u32>) {
    let mut out = out();
    IMAGE.store(kitty.unwrap_or(0), Ordering::Release);
    out.art = Some(out.bytes.len());
    out.bytes.extend_from_slice(bytes);
    MORE.notify_one();
}

/// Takes the kitty image off the screen, if there is one.
pub fn delete_art() {
    let image = IMAGE.swap(0, Ordering::AcqRel);
    if image != 0 {
        push(&art::kitty_delete(image));
    }
}

pub fn busy() -> Busy {
    let out = out();
    match out.art {
        _ if out.bytes.is_empty() => Busy::No,
        Some(_) => Busy::Art,
        None => Busy::Cells,
    }
}

/// Breaks off the image that is on its way. What was sent of it is ended, and
/// deleted.
pub fn cancel_art() {
    let mut out = out();
    let Some(from) = out.art.take() else {
        return;
    };
    if out.at == from {
        *out = Out::new();
        return;
    }
    let sent = out.at.max(from);
    out.bytes.truncate(sent);
    if sent > from {
        // `at` and the image's number stay: if this is not written either,
        // `stop` still knows that something was cut off
        let image = IMAGE.load(Ordering::Acquire);
        out.bytes.extend_from_slice(ABORT);
        out.bytes.extend(end_kitty(image));
        // the cursor that the image began with
        out.bytes.extend_from_slice(b"\x1b8");
    }
}

/// The end of a transfer that may be half done, and of its image.
fn end_kitty(image: u32) -> Vec<u8> {
    if image == 0 {
        return Vec::new();
    }
    [art::KITTY_END, &art::kitty_delete(image)].concat()
}

/// The screen is up: raw mode and the alternate screen.
pub fn is_up() -> bool {
    UP.load(Ordering::Acquire)
}

/// Drops what was not written yet and writes `leave`, in well under a second
/// whatever the terminal does. False when the screen was not up. Safe to call
/// from anywhere, more than once.
pub fn stop(leave: &[u8]) -> bool {
    if !UP.swap(false, Ordering::AcqRel) {
        return false;
    }
    let Some(line) = LINE.get() else {
        return true;
    };
    let until = Instant::now() + LAST_PIECE;
    let out = loop {
        match OUT.try_lock() {
            Ok(out) => break Some(out),
            Err(TryLockError::Poisoned(out)) => break Some(out.into_inner()),
            // a panic on this thread may have it
            Err(TryLockError::WouldBlock) if Instant::now() > until => break None,
            Err(TryLockError::WouldBlock) => thread::sleep(FULL),
        }
    };
    let whole = out.as_ref().is_some_and(|out| out.at == 0);
    let end = [&end_kitty(IMAGE.swap(0, Ordering::AcqRel)), leave].concat();
    let cut = [ABORT, &end].concat();
    let written = line.put_all(if whole { &end } else { &cut }, LAST_READ);
    if !written {
        // it does not read: these few bytes instead of what it has not read
        // SAFETY: no pointers
        unsafe { libc::tcflush(line.file.as_raw_fd(), libc::TCOFLUSH) };
        line.put_all(&cut, LAST_WORDS);
    }
    if let Some(mut out) = out {
        *out = Out::new();
    }
    MORE.notify_all();
    true
}
