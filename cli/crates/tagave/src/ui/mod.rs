//! The now-playing screen: `tagave` with no arguments, on a terminal.
//!
//! It is a client of the daemon's socket and nothing else. Threads read the
//! keys (`input`), the signals (`term`) and the daemon (`link`), and send
//! messages here; this loop keeps the state (`app`) and draws it (`draw`,
//! `column`, `panes`) when something changed, and once a second while music
//! plays. Another thread writes to the terminal (`writer`). Leaving the screen
//! never stops the music.

pub mod app;
pub mod art;
mod column;
mod devices_view;
pub mod draw;
pub mod input;
pub mod keys;
pub mod link;
mod panes;
mod queue_view;
mod search_view;
pub mod term;
pub mod theme;
mod writer;

use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;
use std::panic::{self, AssertUnwindSafe, catch_unwind};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::thread;
use std::time::{Duration, Instant};

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use tagave_proto::{ErrorBody, ErrorCode};

use self::app::{App, Look, To};
use self::art::Protocol;
use self::input::{In, Parser};
use self::link::{Heard, Link};
use self::term::{Env, Screen};
use self::writer::Busy;
use crate::out::Failure;

/// How long the terminal may take to answer its questions.
const ANSWERS: Duration = Duration::from_millis(100);
/// How long a lone ESC may still be the start of one.
const PATIENT: Duration = Duration::from_secs(5);
/// How long the first frame waits for the config, which has the layout.
const FIRST: Duration = Duration::from_millis(200);
/// After leaving, how long commands that are on their way may take.
const LAST: Duration = Duration::from_millis(500);
/// The kitty image's number.
const IMAGE: u32 = 0x7a67;

/// What the threads tell the loop.
// a few messages a second, each moved once
#[allow(clippy::large_enum_variant)]
pub enum Msg {
    Input(Vec<In>),
    /// The terminal is gone.
    Closed,
    /// The terminal has everything it was sent.
    Written,
    Resize,
    /// Going on after a stop.
    Resume,
    Signal(i32),
    Heard(Heard),
    /// A thread failed.
    Broken(String),
}

/// A thread whose panic ends the screen, with its message.
pub fn spawn(name: &str, tx: &Sender<Msg>, work: impl FnOnce() + Send + 'static) {
    let to = tx.clone();
    let started = thread::Builder::new().name(name.into()).spawn(move || {
        if catch_unwind(AssertUnwindSafe(work)).is_err() {
            let said = term::PANIC.lock().unwrap_or_else(|p| p.into_inner()).take();
            let _ = to.send(Msg::Broken(said.unwrap_or_else(|| "tagave failed".into())));
        }
    });
    if let Err(err) = started {
        let _ = tx.send(Msg::Broken(err.to_string()));
    }
}

/// Whether the screen can open here: stdin and stdout are a terminal.
pub fn possible() -> bool {
    use std::io::IsTerminal;
    io::stdin().is_terminal() && io::stdout().is_terminal() && Env::read().usable()
}

pub fn run() -> Result<(), Failure> {
    let env = Env::read();
    let (tx, rx) = channel();
    hook_panics();
    let failed = |err: io::Error| Failure::new(err.to_string());
    term::signals(tx.clone()).map_err(failed)?;
    let (stop, stopped) = UnixStream::pair().map_err(failed)?;
    let screen = Screen::enter(&env.questions(), &tx).map_err(failed)?;
    let input_tx = tx.clone();
    let (reading, read) = channel::<()>();
    spawn("tagave-keys", &tx, move || {
        let _reading = reading;
        input(&input_tx, &stopped);
    });
    let link = Link::start(tx.clone());
    let (look, mut early, answered) = answers(&env, &rx);
    let mut app = App::new(look, Instant::now());
    let mut lp = Loop {
        screen,
        link,
        placed: None,
        answered,
        acting: 0,
    };
    let ended = lp.run(&mut app, &rx, &mut early);
    // what the last keys before this one asked for
    lp.send(&mut app, Instant::now());
    lp.finish(&rx);
    let Loop {
        screen, mut acting, ..
    } = lp;
    // what is typed from now on is the shell's: the thread ends first
    drop(stop);
    let _ = read.recv_timeout(ANSWERS);
    drop(screen);
    let until = Instant::now() + LAST;
    while acting > 0
        && let Ok(msg) = rx.recv_timeout(until.saturating_duration_since(Instant::now()))
    {
        if let Msg::Heard(Heard::Reply(to, _)) = msg {
            acting = acting.saturating_sub(usize::from(to.acts()));
        }
    }
    ended
}

/// Waits a moment for the terminal's answers. Returns what it is like, the
/// messages that came meanwhile, and whether it answered.
fn answers(env: &Env, rx: &Receiver<Msg>) -> (Look, Vec<Msg>, bool) {
    let until = Instant::now() + ANSWERS;
    let (mut light, mut kitty, mut done) = (false, false, false);
    let mut early = Vec::new();
    while !done {
        let left = until.saturating_duration_since(Instant::now());
        match rx.recv_timeout(left) {
            Ok(Msg::Input(found)) => {
                let mut keys = Vec::new();
                for item in found {
                    match item {
                        In::Background(r, g, b) => light = theme::luma(r, g, b) > 0.5,
                        In::Kitty(ok) => kitty = ok,
                        In::Attributes => done = true,
                        typed @ (In::Key(_) | In::Paste(_)) => keys.push(typed),
                    }
                }
                early.push(Msg::Input(keys));
            }
            Ok(msg) => early.push(msg),
            Err(_) => break,
        }
    }
    let look = Look {
        light,
        depth: env.depth(),
        art: env.protocol(kitty),
    };
    (look, early, done)
}

struct Loop {
    screen: Screen,
    link: Link,
    /// The cover an image protocol placed, and where.
    placed: Option<(String, Rect)>,
    /// The terminal answered its questions.
    answered: bool,
    /// Commands sent that were not answered yet.
    acting: usize,
}

impl Loop {
    fn run(
        &mut self,
        app: &mut App,
        rx: &Receiver<Msg>,
        early: &mut Vec<Msg>,
    ) -> Result<(), Failure> {
        for msg in early.drain(..) {
            if let Some(end) = self.handle(app, msg) {
                return end;
            }
        }
        let first = Instant::now() + FIRST;
        loop {
            let now = Instant::now();
            app.tick(now);
            self.send(app, now);
            let mut wake = app.wake(now);
            if app.settled || now >= first {
                self.draw(app, now)
                    .map_err(|err| Failure::new(err.to_string()))?;
            } else {
                wake = Some(first);
            }
            let msg = match wake {
                Some(at) => match rx.recv_timeout(at.saturating_duration_since(Instant::now())) {
                    Ok(msg) => msg,
                    Err(RecvTimeoutError::Timeout) => continue,
                    Err(RecvTimeoutError::Disconnected) => return Ok(()),
                },
                None => match rx.recv() {
                    Ok(msg) => msg,
                    Err(_) => return Ok(()),
                },
            };
            if let Some(end) = self.handle(app, msg) {
                return end;
            }
            // everything that is there, before the next frame
            while let Ok(msg) = rx.try_recv() {
                if let Some(end) = self.handle(app, msg) {
                    return end;
                }
            }
        }
    }

    /// Passes on what the app asks for. What finds no room fails at once, so
    /// nothing waits for its answer.
    fn send(&mut self, app: &mut App, now: Instant) {
        for request in app.take() {
            let to = request.to.clone();
            if self.link.send(request) {
                self.acting += usize::from(to.acts());
            } else {
                let busy = ErrorBody::new(ErrorCode::Unknown, "waiting…");
                app.heard(Heard::Reply(to, Err(busy)), now);
            }
        }
    }

    fn answered_one(&mut self, to: &To) {
        self.acting = self.acting.saturating_sub(usize::from(to.acts()));
    }

    /// `Some` when the screen closes.
    fn handle(&mut self, app: &mut App, msg: Msg) -> Option<Result<(), Failure>> {
        let now = Instant::now();
        match msg {
            Msg::Input(found) => {
                for item in found {
                    match item {
                        In::Key(key) if app.key(key, now) => return Some(Ok(())),
                        In::Paste(text) => app.paste(&text),
                        In::Attributes => self.answered = true,
                        _ => {}
                    }
                }
            }
            // the next frame can go
            Msg::Written => {}
            Msg::Closed => return Some(Ok(())),
            Msg::Resize => self.screen.redraw(),
            Msg::Resume => self.screen.resume(),
            Msg::Signal(signal) => {
                return Some(Err(Failure {
                    code: 128 + signal,
                    text: String::new(),
                }));
            }
            Msg::Heard(heard) => {
                if let Heard::Reply(to, _) = &heard {
                    self.answered_one(to);
                }
                app.heard(heard, now);
            }
            Msg::Broken(why) => return Some(Err(Failure::new(why))),
        }
        None
    }

    fn draw(&mut self, app: &mut App, now: Instant) -> io::Result<()> {
        let (width, height) = self.screen.size();
        if (width, height) != app.size {
            app.resize(width, height);
            self.send(app, now);
        }
        if self.screen.cell.0 > 0 && self.screen.cell.1 > 0 {
            app.cell = self.screen.cell;
        }
        let area = Rect::new(0, 0, width, height);
        let mut frame = Buffer::empty(area);
        let drawn = draw::draw(app, area, &mut frame, now);
        let wanted = match (&app.cover, drawn.art) {
            (Some((url, cover)), Some(spot)) => Some((url.clone(), spot, cover.clone())),
            _ => None,
        };
        let now_placed = wanted.as_ref().map(|(url, spot, _)| (url.clone(), *spot));
        let kitty = app.look.art == Protocol::Kitty;
        if writer::busy() == Busy::Art {
            if now_placed == self.placed && !self.screen.is_dirty(&frame) {
                return Ok(());
            }
            writer::cancel_art();
            self.placed = None;
            self.screen.redraw();
        }
        // the terminal is still reading: `Msg::Written` comes
        if writer::busy() != Busy::No {
            return Ok(());
        }
        let moved = now_placed != self.placed && self.placed.is_some();
        if moved && !kitty {
            // the image is part of the cells: draw them all again
            self.screen.redraw();
        }
        // not every terminal clears a kitty image with the cells
        let cleared = self.screen.show(&frame, drawn.cursor)?;
        if cleared || moved {
            writer::delete_art();
            self.placed = None;
        }
        if now_placed == self.placed {
            return Ok(());
        }
        if let Some((_, spot, cover)) = &wanted {
            if kitty {
                let bytes = art::kitty(cover, IMAGE, *spot, app.cell);
                writer::push_art(&bytes, Some(IMAGE));
            } else {
                writer::push_art(&art::iterm(cover, *spot, app.cell), None);
            }
        }
        self.placed = now_placed;
        Ok(())
    }

    /// Before the terminal is given back: answers that are still on their way
    /// are waited for a moment, and dropped, so the shell does not get them.
    fn finish(&mut self, rx: &Receiver<Msg>) {
        if self.answered {
            return;
        }
        let until = Instant::now() + ANSWERS;
        while let Ok(msg) = rx.recv_timeout(until.saturating_duration_since(Instant::now())) {
            match msg {
                Msg::Input(found) if found.contains(&In::Attributes) => return,
                Msg::Heard(Heard::Reply(to, _)) => self.answered_one(&to),
                _ => {}
            }
        }
        // SAFETY: no pointers
        unsafe { libc::tcflush(0, libc::TCIFLUSH) };
    }
}

/// A panic on this thread puts the terminal back before it is printed; one
/// on another thread is kept for [`Msg::Broken`] while the screen is up.
fn hook_panics() {
    let screen = thread::current().id();
    let before = panic::take_hook();
    panic::set_hook(Box::new(move |info| {
        if thread::current().id() == screen || !writer::is_up() {
            term::restore();
            before(info);
        } else {
            let said = info
                .payload()
                .downcast_ref::<&str>()
                .map(|said| (*said).to_owned())
                .or_else(|| info.payload().downcast_ref::<String>().cloned());
            *term::PANIC.lock().unwrap_or_else(|p| p.into_inner()) = said;
        }
    }));
}

/// Reads the keys, and the answers, from stdin, until the other end of
/// `stopped` closes.
fn input(tx: &Sender<Msg>, stopped: &UnixStream) {
    let mut parser = Parser::default();
    let mut buf = [0u8; 4096];
    let patient = Instant::now() + PATIENT;
    loop {
        if Instant::now() > patient {
            parser.hurry();
        }
        let wait = parser.wait().map_or(-1, |wait| wait.as_millis() as i32);
        let mut polls = [0, stopped.as_raw_fd()].map(|fd| libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        });
        // SAFETY: two pollfds of ours
        let ready = unsafe { libc::poll(polls.as_mut_ptr(), 2, wait) };
        if ready > 0 && polls[1].revents != 0 {
            return;
        }
        let found = match ready {
            0 => parser.idle(),
            1.. => {
                // SAFETY: the buffer is ours, with its length
                let read = unsafe { libc::read(0, buf.as_mut_ptr().cast(), buf.len()) };
                match read {
                    1.. => parser.feed(&buf[..read as usize]),
                    0 => {
                        let _ = tx.send(Msg::Closed);
                        return;
                    }
                    _ if interrupted() => continue,
                    _ => {
                        let _ = tx.send(Msg::Closed);
                        return;
                    }
                }
            }
            _ if interrupted() => continue,
            _ => {
                let _ = tx.send(Msg::Closed);
                return;
            }
        };
        if !found.is_empty() && tx.send(Msg::Input(found)).is_err() {
            return;
        }
    }
}

fn interrupted() -> bool {
    matches!(
        io::Error::last_os_error().raw_os_error(),
        Some(libc::EINTR | libc::EAGAIN)
    )
}
