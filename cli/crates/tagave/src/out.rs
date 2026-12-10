//! What people and scripts see. Names come from files' tags and other
//! devices, so each goes through [`clean`] or [`json`] before it is printed.

use std::fmt::{self, Write as _};
use std::io::{self, IsTerminal, Write};

use crossterm::terminal;
use serde_json::Value;
use tagave_proto::{
    DeviceView, ErrorBody, PlayData, PlayState, Queued, Status, TrackView, exit_code,
};

use crate::pick::{GAP, column, columns};

/// What a command that failed leaves on stderr, and its exit code.
#[derive(Debug)]
pub struct Failure {
    pub code: i32,
    /// Safe to print. Empty: there is nothing to say.
    pub text: String,
}

impl Failure {
    /// With exit code 1. Several lines become one.
    pub fn new(text: impl AsRef<str>) -> Self {
        let lines = text.as_ref().lines().map(|line| clean(line.trim()));
        let lines: Vec<String> = lines.filter(|line| !line.is_empty()).collect();
        Self {
            code: 1,
            text: lines.join(" "),
        }
    }
}

impl From<ErrorBody> for Failure {
    fn from(err: ErrorBody) -> Self {
        Self {
            code: exit_code(&err.code),
            ..Self::new(&err.message)
        }
    }
}

/// Text that cannot steer the terminal or turn the line around.
pub fn clean(text: &str) -> String {
    text.chars().filter(|c| !steers(*c)).collect()
}

fn steers(c: char) -> bool {
    let turns = matches!(c, '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}');
    turns || c.is_control()
}

/// One line of JSON. The characters [`clean`] drops are escaped: JSON itself
/// escapes only some of them.
pub fn json(value: &Value) -> String {
    let mut line = String::new();
    for c in value.to_string().chars() {
        if steers(c) {
            // all of them are below U+10000
            let _ = write!(line, "\\u{:04x}", u32::from(c));
        } else {
            line.push(c);
        }
    }
    line
}

/// Prints to stdout. The program ends when nobody reads it any more
/// (`| head -1`).
pub fn line(text: impl fmt::Display) {
    let mut out = io::stdout().lock();
    if let Err(err) = writeln!(out, "{text}").and_then(|()| out.flush()) {
        if err.kind() == io::ErrorKind::BrokenPipe {
            std::process::exit(0);
        }
        note(err);
        std::process::exit(1);
    }
}

/// Prints to stderr, if it can.
pub fn note(text: impl fmt::Display) {
    let _ = writeln!(io::stderr(), "{text}");
}

/// How wide stdout is; `None` when it is not a terminal.
pub fn width() -> Option<u16> {
    if !io::stdout().is_terminal() {
        return None;
    }
    let size = terminal::size().ok().filter(|size| size.0 > 0);
    Some(size.map_or(80, |size| size.0))
}

/// `waiting…` on a terminal's stderr, until it is dropped.
pub struct Waiting(bool);

impl Waiting {
    pub fn show() -> Self {
        let shown = io::stderr().is_terminal();
        if shown {
            let _ = write!(io::stderr(), "waiting…");
        }
        Self(shown)
    }
}

impl Drop for Waiting {
    fn drop(&mut self) {
        if self.0 {
            let _ = write!(io::stderr(), "\r\x1b[K");
        }
    }
}

/// One line of a list.
pub struct Row {
    /// `▶` in front.
    pub marked: bool,
    pub n: Option<u32>,
    pub cells: Vec<String>,
}

/// The rows in columns. On a terminal the widest columns are cut until the
/// lines fit.
pub fn table(rows: &[Row], width: Option<u16>) -> Vec<String> {
    let last = rows.iter().filter_map(|row| row.n).max();
    let digits = last.map(|n| n.to_string().len());
    let clean_row = |row: &Row| row.cells.iter().map(|cell| clean(cell)).collect();
    let cells: Vec<Vec<String>> = rows.iter().map(clean_row).collect();
    let mut widths = Vec::new();
    for row in &cells {
        widths.resize(widths.len().max(row.len()), 0);
        for (width, cell) in widths.iter_mut().zip(row) {
            *width = columns(cell).max(*width);
        }
    }
    if let Some(width) = width {
        let front = 3 + digits.map_or(0, |digits| digits + GAP);
        let room = usize::from(width).saturating_sub(front);
        // the gap after the last column is not printed
        while widths.iter().map(|width| width + GAP).sum::<usize>() > room + 1 {
            match widths.iter_mut().max() {
                Some(most) if *most > 4 => *most -= 1,
                _ => break,
            }
        }
    }
    let line = |(row, cells): (&Row, &Vec<String>)| {
        let mut line = String::from(if row.marked { "▶  " } else { "   " });
        if let Some(digits) = digits {
            let n = row.n.map(|n| n.to_string()).unwrap_or_default();
            let _ = write!(line, "{n:>digits$}  ");
        }
        for (cell, width) in cells.iter().zip(&widths) {
            line += &column(cell, *width);
        }
        line.trim_end().to_owned()
    };
    rows.iter().zip(&cells).map(line).collect()
}

/// A device as `tagave devices` and the screen list it.
pub fn device_row(device: &DeviceView) -> Row {
    let note = if device.here {
        "this terminal"
    } else if !device.online {
        "offline"
    } else if device.blocked {
        "waiting for a tap"
    } else {
        ""
    };
    Row {
        marked: device.playing,
        n: Some(device.n),
        cells: vec![device.name.clone(), note.into()],
    }
}

/// What the person would not expect of music that went somewhere.
pub fn played(data: &PlayData) -> Vec<String> {
    let mut lines: Vec<String> = data.queued.as_ref().and_then(queued).into_iter().collect();
    if data.waiting_for_tap {
        let device = clean(&data.device.name);
        lines.push(format!("{device}: waiting for a tap"));
    }
    lines
}

/// When the queue did not take everything.
pub fn queued(queued: &Queued) -> Option<String> {
    let tracks = queued.tracks;
    match queued.total {
        _ if !queued.truncated => None,
        Some(total) => Some(format!("Queued {tracks} of {total} tracks")),
        None => Some(format!("Queued {tracks} tracks, limit reached")),
    }
}

/// `1:05`, `1:02:05`.
pub fn clock(ms: u64) -> String {
    let (h, m, s) = (ms / 3_600_000, ms / 60_000 % 60, ms / 1000 % 60);
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m}:{s:02}")
    }
}

/// `So What · Miles Davis · Kind of Blue`.
pub fn track(track: &TrackView) -> String {
    let parts = [&track.title, &track.artist, &track.album].map(|part| clean(part));
    let parts: Vec<_> = parts.into_iter().filter(|part| !part.is_empty()).collect();
    parts.join(" · ")
}

/// What plays, in one line.
pub fn now(status: &Status) -> String {
    let state = match status.state {
        PlayState::Playing => "Playing",
        PlayState::Paused => "Paused",
        PlayState::Stopped => "Stopped",
    };
    let Some(playing) = &status.track else {
        return state.into();
    };
    let length = playing.duration_ms.map(|ms| format!(" / {}", clock(ms)));
    let waiting = status.waiting.as_ref();
    let waiting = waiting.map(|why| format!("  {}", clean(why)));
    format!(
        "{state:<7}  {}  {}{}  {}{}",
        track(playing),
        clock(status.position_ms),
        length.unwrap_or_default(),
        clean(&status.device.name),
        waiting.unwrap_or_default()
    )
}
