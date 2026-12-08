//! The terminal while the screen is up: raw mode and the alternate screen,
//! put back on every way out; the questions about its colours and images;
//! the signals; and the cells, drawn where they changed.

use std::io;
use std::os::fd::AsRawFd;
use std::sync::Mutex;
use std::sync::mpsc::Sender;
use std::time::Duration;

use crossterm::terminal;
use ratatui::backend::{Backend, CrosstermBackend};
use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use signal_hook::consts::{SIGCONT, SIGHUP, SIGINT, SIGQUIT, SIGTERM, SIGTSTP, SIGWINCH};
use signal_hook::iterator::Signals;

use super::art::Protocol;
use super::theme::Depth;
use super::{Msg, writer};

/// Into the alternate screen, cursor hidden; pasted text comes marked (2004).
const ENTER: &[u8] = b"\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[2J";
/// Out of it, as the terminal was: no colours, cursor shown.
const LEAVE: &[u8] = b"\x1b[?2026l\x1b[0m\x1b[?2004l\x1b[?25h\x1b[?1049l";
/// Kitty's image protocol, then the background colour, then Device
/// Attributes, which every terminal answers, and answers last.
const KITTY_QUESTION: &[u8] = b"\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\";
const BACKGROUND_QUESTION: &[u8] = b"\x1b]11;?\x1b\\";
const ATTRIBUTES_QUESTION: &[u8] = b"\x1b[c";
/// A frame shows at once (DEC mode 2026); terminals without it ignore this.
const BEGIN: &[u8] = b"\x1b[?2026h";
const END: &[u8] = b"\x1b[?2026l";
/// After a signal, how long the screen may take to close by itself.
const LAST_CHANCE: Duration = Duration::from_secs(2);

/// What a panic on another thread said.
pub static PANIC: Mutex<Option<String>> = Mutex::new(None);

/// What the environment says about the terminal.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Env {
    pub term: Option<String>,
    pub no_color: Option<String>,
    pub colorterm: Option<String>,
    /// `TMUX`
    pub tmux: bool,
    /// `STY`: GNU screen.
    pub screen: bool,
    /// `SSH_CONNECTION` or `SSH_TTY`
    pub ssh: bool,
    pub term_program: Option<String>,
    pub lc_terminal: Option<String>,
}

impl Env {
    pub fn read() -> Self {
        let var = |name| std::env::var(name).ok();
        Self {
            term: var("TERM"),
            no_color: var("NO_COLOR"),
            colorterm: var("COLORTERM"),
            tmux: var("TMUX").is_some(),
            screen: var("STY").is_some(),
            ssh: var("SSH_CONNECTION").or(var("SSH_TTY")).is_some(),
            term_program: var("TERM_PROGRAM"),
            lc_terminal: var("LC_TERMINAL"),
        }
    }

    /// A terminal that the screen can work with.
    pub fn usable(&self) -> bool {
        self.term
            .as_deref()
            .is_some_and(|term| !term.is_empty() && term != "dumb")
    }

    pub fn depth(&self) -> Depth {
        Depth::of(self.no_color.as_deref(), self.colorterm.as_deref())
    }

    /// Inside tmux or screen: their windows would not move an image along.
    pub fn multiplexed(&self) -> bool {
        let term = self.term.as_deref().unwrap_or_default();
        self.tmux || self.screen || term.starts_with("tmux") || term.starts_with("screen")
    }

    /// No images: in tmux and screen, and over ssh, where one takes long.
    fn plain(&self) -> bool {
        self.ssh || self.multiplexed()
    }

    /// iTerm2 and WezTerm take iTerm2's images.
    fn iterm(&self) -> bool {
        let program = self.term_program.as_deref();
        matches!(program, Some("iTerm.app" | "WezTerm"))
            || self.lc_terminal.as_deref() == Some("iTerm2")
    }

    /// What to ask the terminal.
    pub fn questions(&self) -> Vec<u8> {
        let mut out = Vec::new();
        if !self.plain() && self.depth() != Depth::None {
            out.extend_from_slice(KITTY_QUESTION);
        }
        // GNU screen takes an OSC for itself; old tmux calls itself that too
        let term = self.term.as_deref().unwrap_or_default();
        if !self.screen && (self.tmux || !term.starts_with("screen")) {
            out.extend_from_slice(BACKGROUND_QUESTION);
        }
        out.extend_from_slice(ATTRIBUTES_QUESTION);
        out
    }

    /// How the cover is shown; `kitty`: the terminal answered kitty's question.
    pub fn protocol(&self, kitty: bool) -> Protocol {
        if self.depth() == Depth::None {
            Protocol::Off
        } else if self.plain() {
            Protocol::Blocks
        } else if kitty {
            Protocol::Kitty
        } else if self.iterm() {
            Protocol::Iterm
        } else {
            Protocol::Blocks
        }
    }
}

/// Raw mode and the alternate screen, until dropped.
pub struct Screen {
    shown: Buffer,
    cursor: Option<(u16, u16)>,
    /// The frame needs to be drawn whole.
    dirty: bool,
    pub cell: (u16, u16),
}

impl Screen {
    /// Asks `questions` first.
    pub fn enter(questions: &[u8], tx: &Sender<Msg>) -> io::Result<Self> {
        terminal::enable_raw_mode()?;
        if let Err(err) = writer::start(tx) {
            let _ = terminal::disable_raw_mode();
            return Err(err);
        }
        writer::push(&[ENTER, questions].concat());
        Ok(Self {
            shown: Buffer::empty(Rect::ZERO),
            cursor: None,
            dirty: true,
            cell: (0, 0),
        })
    }

    /// Columns and rows, and a cell's size in pixels when known.
    pub fn size(&mut self) -> (u16, u16) {
        let (cols, rows, cell) = size();
        self.cell = cell;
        (cols, rows)
    }

    /// Draws everything next time: after a resize, or when the terminal
    /// may have lost the screen.
    pub fn redraw(&mut self) {
        self.dirty = true;
    }

    /// Whether `frame` will be drawn whole.
    pub fn is_dirty(&self, frame: &Buffer) -> bool {
        self.dirty || self.shown.area != frame.area
    }

    /// Draws `frame` where it differs from what is shown. True when the
    /// screen was cleared first, images included.
    pub fn show(&mut self, frame: &Buffer, cursor: Option<(u16, u16)>) -> io::Result<bool> {
        let whole = self.is_dirty(frame);
        if !whole && self.shown == *frame && self.cursor == cursor {
            return Ok(false);
        }
        self.cursor = cursor;
        let mut bytes = BEGIN.to_vec();
        if whole {
            bytes.extend_from_slice(b"\x1b[0m\x1b[2J");
            self.shown = Buffer::empty(frame.area);
            self.dirty = false;
        }
        let mut cells = CrosstermBackend::new(&mut bytes);
        cells.draw(self.shown.diff(frame).into_iter())?;
        #[cfg(debug_assertions)]
        crate::testing::breaks();
        match cursor {
            Some((x, y)) => {
                cells.set_cursor_position((x, y))?;
                cells.show_cursor()?;
            }
            None => cells.hide_cursor()?,
        }
        self.shown = frame.clone();
        bytes.extend_from_slice(END);
        writer::push(&bytes);
        Ok(whole)
    }

    /// Takes raw mode and the alternate screen up again after a stop.
    pub fn resume(&mut self) {
        // the shell may have changed the mode, and crossterm thinks it is on
        let _ = terminal::disable_raw_mode();
        let _ = terminal::enable_raw_mode();
        writer::cancel_art();
        writer::push(ENTER);
        self.dirty = true;
    }
}

impl Drop for Screen {
    fn drop(&mut self) {
        restore();
    }
}

/// The terminal as it was. Safe to call from anywhere, more than once.
pub fn restore() {
    if writer::stop(LEAVE) {
        let _ = terminal::disable_raw_mode();
    }
}

/// Columns, rows, and a cell's pixels (0 when unknown).
fn size() -> (u16, u16, (u16, u16)) {
    let mut size = libc::winsize {
        ws_row: 0,
        ws_col: 0,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: the size is ours to write
    let read = unsafe { libc::ioctl(io::stdout().as_raw_fd(), libc::TIOCGWINSZ, &mut size) };
    let (cols, rows) = (size.ws_col, size.ws_row);
    // a line that nobody told its size
    if read != 0 || cols == 0 || rows == 0 {
        return (80, 24, (0, 0));
    }
    (cols, rows, (size.ws_xpixel / cols, size.ws_ypixel / rows))
}

/// Signals become messages. A stop from outside (SIGTSTP) is not taken: the
/// screen does not offer suspending. After SIGTERM, SIGHUP, SIGINT or
/// SIGQUIT the screen has [`LAST_CHANCE`] to close; then the terminal is
/// restored from here and the program ends.
pub fn signals(tx: Sender<Msg>) -> io::Result<()> {
    let mut signals = Signals::new([SIGTERM, SIGHUP, SIGINT, SIGQUIT, SIGWINCH, SIGCONT, SIGTSTP])?;
    let reply_to = tx.clone();
    super::spawn("tagave-signals", &reply_to, move || {
        for signal in signals.forever() {
            let msg = match signal {
                SIGWINCH => Msg::Resize,
                SIGCONT => Msg::Resume,
                SIGTSTP => continue,
                signal => {
                    std::thread::spawn(move || {
                        std::thread::sleep(LAST_CHANCE);
                        restore();
                        std::process::exit(128 + signal);
                    });
                    Msg::Signal(signal)
                }
            };
            if tx.send(msg).is_err() {
                return;
            }
        }
    });
    Ok(())
}
