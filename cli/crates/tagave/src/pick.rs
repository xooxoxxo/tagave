//! The pick list: what a name could mean, and the keys that choose.
//!
//! It is drawn below the prompt on stderr, not on a screen of its own, and
//! stays there when it is done.

use std::fmt;
use std::io::{self, Write};
use std::sync::Mutex;
use std::thread;

use crossterm::cursor::MoveUp;
use crossterm::event::{self, Event, KeyCode, KeyEventKind, KeyModifiers};
use crossterm::queue;
use crossterm::style::{Attribute, Print, SetAttribute};
use crossterm::terminal::{self, Clear, ClearType};
use ratatui::buffer::CellWidth;
use signal_hook::consts::{SIGHUP, SIGINT, SIGQUIT, SIGTERM};
use signal_hook::iterator::Signals;
use signal_hook::low_level::emulate_default_handler;
use tagave_proto::{Choice, ErrorCode, Kind, MAX_CHOICES, exit_code};
use unicode_segmentation::UnicodeSegmentation;

use crate::out::clean;

/// Blanks between two columns.
pub(crate) const GAP: usize = 2;
/// How wide the names and the second column are, when there is room.
const TITLE: usize = 22;
const SUB: usize = 16;
/// The number and the blanks around it.
const NUMBER: usize = 5;

#[derive(Debug)]
pub enum PickError {
    /// There is no terminal to ask on.
    Ambiguous(Vec<Choice>),
    Io(io::Error),
}

impl PickError {
    pub fn exit_code(&self) -> i32 {
        match self {
            Self::Ambiguous(_) => exit_code(&ErrorCode::Ambiguous),
            Self::Io(_) => 1,
        }
    }
}

impl fmt::Display for PickError {
    /// For `Ambiguous` the list itself.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Ambiguous(choices) => f.write_str(&list(choices, None).join("\n")),
            Self::Io(err) => err.fmt(f),
        }
    }
}

impl std::error::Error for PickError {}

/// Asks which of these; the answer is a choice's `n`. `None`: Esc or Ctrl-C.
/// `tty`: stdin and stderr are a terminal.
pub fn pick(choices: &[Choice], tty: bool) -> Result<Option<u32>, PickError> {
    if !tty {
        return Err(PickError::Ambiguous(choices.to_vec()));
    }
    pick_from(choices, event::read)
}

/// [`pick`] on the terminal, with the events from `next`.
pub fn pick_from(
    choices: &[Choice],
    next: impl FnMut() -> io::Result<Event>,
) -> Result<Option<u32>, PickError> {
    let size = terminal::size()
        .ok()
        .filter(|size| size.0 > 0 && size.1 > 0);
    let size = size.unwrap_or((80, 24));
    let _raw = Raw::new().map_err(PickError::Io)?;
    run(choices, size, next, &mut io::stderr()).map_err(PickError::Io)
}

/// Keys come one by one until this is dropped, also by an error or a panic.
pub(crate) struct Raw;

impl Raw {
    pub(crate) fn new() -> io::Result<Self> {
        restore_on_signals()?;
        terminal::enable_raw_mode()?;
        Ok(Self)
    }
}

/// From now on a signal that ends the program puts the terminal back first.
fn restore_on_signals() -> io::Result<()> {
    static ON: Mutex<bool> = Mutex::new(false);
    let mut on = ON.lock().unwrap_or_else(|p| p.into_inner());
    if !*on {
        let mut signals = Signals::new([SIGTERM, SIGHUP, SIGINT, SIGQUIT])?;
        let wait = move || {
            for signal in signals.forever() {
                if terminal::is_raw_mode_enabled().unwrap_or(true) {
                    drop(Raw);
                }
                // ends the program
                let _ = emulate_default_handler(signal);
            }
        };
        thread::Builder::new()
            .name("tagave-signals".into())
            .spawn(wait)?;
        *on = true;
    }
    Ok(())
}

impl Drop for Raw {
    fn drop(&mut self) {
        let _ = terminal::disable_raw_mode();
        let _ = io::stderr().write_all(b"\n");
    }
}

/// The list and its keys, on a terminal of this size in raw mode.
pub fn run(
    choices: &[Choice],
    (mut width, mut height): (u16, u16),
    mut next: impl FnMut() -> io::Result<Event>,
    out: &mut impl Write,
) -> io::Result<Option<u32>> {
    let choices = &choices[..choices.len().min(MAX_CHOICES as usize)];
    let prompt = match choices.len() {
        0 => return Ok(None),
        1 => "pick 1 › ".to_owned(),
        last => format!("pick 1-{last} › "),
    };
    let mut at = 0;
    let mut lines = around(at, list(choices, Some(width)), height);
    draw(out, &lines, &prompt)?;
    let picked = loop {
        let key = match next()? {
            Event::Key(key) if key.kind != KeyEventKind::Release => key,
            Event::Resize(columns, rows) => {
                (width, height) = (columns, rows);
                continue;
            }
            _ => continue,
        };
        let held = key.modifiers & (KeyModifiers::CONTROL | KeyModifiers::ALT);
        let before = at;
        match key.code {
            KeyCode::Char('c') if held == KeyModifiers::CONTROL => break None,
            KeyCode::Esc => break None,
            KeyCode::Enter => break Some(at),
            KeyCode::Up => at = at.saturating_sub(1),
            KeyCode::Down => at = (at + 1).min(choices.len() - 1),
            KeyCode::Char(c @ '1'..='9') if held.is_empty() => {
                let row = c as usize - '1' as usize;
                if row < choices.len() {
                    break Some(row);
                }
            }
            _ => {}
        }
        if at != before {
            // a window made smaller has wrapped the lines
            let wrapped = |line: &str| columns(line).div_ceil(width.max(1).into()).max(1);
            let up =
                lines.iter().map(|(_, line)| wrapped(line)).sum::<usize>() + wrapped(&prompt) - 1;
            queue!(
                out,
                MoveUp(up as u16),
                Print('\r'),
                Clear(ClearType::FromCursorDown)
            )?;
            lines = around(at, list(choices, Some(width)), height);
            draw(out, &lines, &prompt)?;
        }
    };
    let picked = picked.map(|row| choices[row].n);
    if let Some(n) = picked {
        write!(out, "{n}")?;
        out.flush()?;
    }
    Ok(picked)
}

/// As many lines as fit above the prompt, with the one at `at`, marked.
fn around(at: usize, lines: Vec<String>, height: u16) -> Vec<(bool, String)> {
    let fit = usize::from(height).saturating_sub(1).max(1);
    let from = (at + 1).saturating_sub(fit);
    let lines = lines.into_iter().enumerate().skip(from).take(fit);
    lines.map(|(row, line)| (row == at, line)).collect()
}

fn draw(out: &mut impl Write, lines: &[(bool, String)], prompt: &str) -> io::Result<()> {
    for (marked, line) in lines {
        if *marked {
            let (on, off) = (Attribute::Reverse, Attribute::Reset);
            queue!(out, SetAttribute(on), Print(line), SetAttribute(off))?;
        } else {
            queue!(out, Print(line))?;
        }
        queue!(out, Print("\r\n"))?;
    }
    queue!(out, Print(prompt))?;
    out.flush()
}

/// One line per choice: number, name, the second column, year, and the kind
/// when there are several. They stay narrower than `width`.
pub fn list(choices: &[Choice], width: Option<u16>) -> Vec<String> {
    let rows: Vec<_> = choices
        .iter()
        .map(|choice| (choice, clean(&choice.title), clean(&choice.sub)))
        .collect();
    let mixed = choices.iter().any(|choice| choice.kind != choices[0].kind);
    let dated = choices.iter().any(|choice| choice.year.is_some());
    let widest = |of: &dyn Fn(&(&Choice, String, String)) -> usize| rows.iter().map(of).max();
    let longest = widest(&|row| columns(&row.1)).unwrap_or(0);
    let longest_sub = widest(&|row| columns(&row.2)).unwrap_or(0);

    let (mut title, mut sub) = (longest.max(TITLE), longest_sub.max(SUB));
    // the last column can be cut too
    let most = width.map(|width| usize::from(width).saturating_sub(1).max(1));
    if let Some(most) = most {
        let years = if dated { 4 + GAP } else { 0 };
        let kinds = if mixed { 8 + GAP } else { 0 };
        let room = most.saturating_sub(NUMBER + years + kinds + GAP);
        if title + sub > room {
            let third = room / 3;
            title = longest.min(room.saturating_sub(longest_sub.min(third)));
            sub = longest_sub.min(room - title);
        }
    }
    let line = |(choice, name, second): &(&Choice, String, String)| {
        let mut line = format!("{:>3}  ", choice.n);
        line += &column(name, title);
        line += &column(second, sub);
        if dated {
            let year = choice.year.map(|year| year.to_string());
            line += &column(&year.unwrap_or_default(), 4);
        }
        if mixed {
            line += match choice.kind {
                Kind::Album => "album",
                Kind::Artist => "artist",
                Kind::Playlist => "playlist",
                Kind::Track => "track",
            };
        }
        let line = line.trim_end();
        most.map_or_else(|| line.to_owned(), |most| cut(line, most))
    };
    rows.iter().map(line).collect()
}

/// Exactly `width` columns, and the gap.
pub(crate) fn column(text: &str, width: usize) -> String {
    let text = cut(text, width);
    let blanks = width.saturating_sub(columns(&text)) + GAP;
    text + &" ".repeat(blanks)
}

/// The columns that `text` takes, counted as the screen draws it: by what
/// shows as one character, such as a letter with its accents or an emoji made
/// of several.
pub(crate) fn columns(text: &str) -> usize {
    text.graphemes(true).map(wide).sum()
}

fn wide(shown: &str) -> usize {
    // nothing is drawn for one
    if shown.contains(char::is_control) {
        return 0;
    }
    shown.cell_width().into()
}

/// At most `width` columns, with `…` for what is missing.
pub(crate) fn cut(text: &str, width: usize) -> String {
    if columns(text) <= width {
        return text.to_owned();
    }
    let mut left = width.saturating_sub(1);
    let fits = |shown: &&str| {
        let fits = wide(shown) <= left;
        left = left.saturating_sub(wide(shown));
        fits
    };
    let mut short: String = text.graphemes(true).take_while(fits).collect();
    if width > 0 {
        short.push('…');
    }
    short
}
