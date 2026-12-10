//! What both layouts share: lines that are cut to fit, the progress bar,
//! the device line, the keys at the bottom, and the key list.

use std::time::Instant;

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::Style;
use tagave_proto::PlayState;

use super::app::{App, View};
use super::keys::Action;
use super::{column, panes};
use crate::out::{clean, clock};
use crate::pick::{columns, cut};

/// What the screen needs after the cells are drawn.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Drawn {
    /// Where the cursor shows: the search field.
    pub cursor: Option<(u16, u16)>,
    /// Where an image protocol places the cover.
    pub art: Option<Rect>,
}

/// Pieces of a line, each with its style.
pub type Parts = Vec<(String, Style)>;

/// The whole screen into `buf`.
pub fn draw(app: &App, area: Rect, buf: &mut Buffer, now: Instant) -> Drawn {
    buf.set_style(area, app.theme.base());
    if area.width == 0 || area.height == 0 {
        return Drawn::default();
    }
    if app.shows_panes() {
        panes::draw(app, area, buf, now)
    } else {
        column::draw(app, area, buf, now)
    }
}

pub fn width(parts: &Parts) -> usize {
    parts.iter().map(|(text, _)| columns(text)).sum()
}

/// Writes `parts` from `x`, cut at `max` columns.
pub fn put(buf: &mut Buffer, x: u16, y: u16, max: u16, parts: &Parts) {
    let mut x = x;
    let mut left = usize::from(max);
    for (text, style) in parts {
        if left == 0 {
            break;
        }
        let text = cut(text, left);
        let (end, _) = buf.set_stringn(x, y, &text, left, *style);
        left -= usize::from(end - x).min(left);
        x = end;
    }
}

/// `parts` in the middle of row `y` of `area`.
pub fn centred(buf: &mut Buffer, area: Rect, y: u16, parts: &Parts) {
    let free = usize::from(area.width).saturating_sub(width(parts));
    put(buf, area.x + (free / 2) as u16, y, area.width, parts);
}

/// `━━━━━─────`.
pub fn bar(app: &App, cells: u16, now: Instant) -> Parts {
    let status = app.status.as_ref();
    let length = status
        .and_then(|s| s.track.as_ref()?.duration_ms)
        .filter(|l| *l > 0);
    let done = length.map_or(0, |length| {
        let part = app.position(now) as f64 / length as f64;
        (part * f64::from(cells)).round() as usize
    });
    let done = done.min(usize::from(cells));
    vec![
        ("━".repeat(done), app.theme.accent()),
        ("─".repeat(usize::from(cells) - done), app.theme.dim()),
    ]
}

/// `4:12` and the track's length, if known.
pub fn times(app: &App, now: Instant) -> (String, Option<String>) {
    let length = app
        .status
        .as_ref()
        .and_then(|s| s.track.as_ref()?.duration_ms);
    (clock(app.position(now)), length.map(clock))
}

/// `▶`, `‖` or `■`.
pub fn glyph(app: &App) -> &'static str {
    match app.status.as_ref().map(|status| status.state) {
        Some(PlayState::Playing) => "▶",
        Some(PlayState::Paused) => "‖",
        _ => "■",
    }
}

/// The device that plays: `This terminal`, or another one's name.
pub fn device(app: &App) -> String {
    match &app.status {
        Some(status) if !status.here => clean(&status.device.name),
        _ => "This terminal".into(),
    }
}

pub fn volume(app: &App) -> String {
    app.status
        .as_ref()
        .map_or(0, |status| status.volume)
        .to_string()
}

/// `Miles Davis · 1959`.
pub fn joined(parts: &[String]) -> String {
    let parts: Vec<_> = parts
        .iter()
        .filter(|part| !part.is_empty())
        .cloned()
        .collect();
    parts.join(" · ")
}

/// The keys for this view, with what they do.
fn hints(app: &App) -> Vec<(String, &'static str)> {
    let keys = &app.keys;
    let key = |action| keys.label(action);
    let both = |a, b| format!("{}/{}", key(a), key(b));
    match app.view {
        View::Main => vec![
            (key(Action::Toggle), "play"),
            (key(Action::Next), "next"),
            (key(Action::Previous), "prev"),
            (key(Action::Search), "search"),
            (key(Action::Queue), "queue"),
            (key(Action::Devices), "devices"),
            (key(Action::Help), "keys"),
        ],
        View::Queue => vec![
            (key(Action::Select), "play"),
            (key(Action::Remove), "remove"),
            (both(Action::MoveDown, Action::MoveUp), "move"),
            ("esc".into(), "back"),
        ],
        View::Devices => vec![
            (key(Action::Select), "play there"),
            (key(Action::Here), "here"),
            ("esc".into(), "back"),
        ],
        View::Search if app.search.typing => {
            vec![("enter".into(), "search"), ("esc".into(), "back")]
        }
        View::Search => vec![
            ("1-9".into(), "play"),
            (key(Action::Search), "edit"),
            ("esc".into(), "back"),
        ],
        View::Help => vec![("esc".into(), "back")],
    }
}

/// The keys that fit in `cells`; the last one always stays.
pub fn hint_line(app: &App, cells: u16) -> Parts {
    let mut hints = hints(app);
    // an action whose keys were all given to others
    hints.retain(|(key, _)| !key.is_empty());
    let line = |hints: &[(String, &'static str)]| {
        let mut parts = Parts::new();
        for (n, (key, what)) in hints.iter().enumerate() {
            if n > 0 {
                parts.push(("   ".into(), app.theme.dim()));
            }
            parts.push((key.clone(), app.theme.accent()));
            parts.push((format!(" {what}"), app.theme.dim()));
        }
        parts
    };
    while hints.len() > 1 && width(&line(&hints)) > usize::from(cells) {
        hints.remove(hints.len() - 2);
    }
    line(&hints)
}

/// The key list, in two columns when one is too low. `↑` and `↓` at the right
/// say that there is more.
pub fn help(app: &App, area: Rect, buf: &mut Buffer) {
    if area.width == 0 || area.height == 0 {
        return;
    }
    let rows = app.keys.help();
    let keys = rows.iter().map(|(keys, _)| columns(keys)).max();
    let keys = keys.unwrap_or(0).min(12);
    let per = usize::from(area.height);
    let column = keys + 2 + 14;
    let two = rows.len() > per && usize::from(area.width) >= column * 2 + 3;
    let fit = if two { per * 2 } else { per };
    let last = rows.len().saturating_sub(fit);
    let top = app.help_at.get().min(last);
    app.help_at.set(top);
    for (n, (key, what)) in rows.iter().skip(top).take(fit).enumerate() {
        let (col, row) = (n / per, n % per);
        let x = area.x + (col * (column + 3)) as u16;
        let pad = keys.saturating_sub(columns(key));
        let parts = vec![
            (" ".repeat(pad), app.theme.text()),
            (key.clone(), app.theme.accent()),
            (format!("  {what}"), app.theme.text()),
        ];
        let room = (area.x + area.width).saturating_sub(x);
        put(buf, x, area.y + row as u16, room, &parts);
    }
    let mut more = |row: u16, sign: &str| {
        let right = area.x + area.width - 1;
        let sign = vec![(sign.into(), app.theme.accent())];
        put(buf, right, area.y + row, 1, &sign);
    };
    if top > 0 {
        more(0, "↑");
    }
    if top < last {
        more(area.height - 1, "↓");
    }
}
