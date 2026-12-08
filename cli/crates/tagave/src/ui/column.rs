//! The quiet column: centred, nothing framed. The queue, devices, search and
//! keys take its place when asked for.

use std::time::Instant;

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;

use super::app::{App, View};
use super::draw::{self, Drawn, Parts, centred};
use super::{devices_view, queue_view, search_view};
use crate::out::clean;

/// The bar's longest.
const BAR: u16 = 48;
/// The widest list.
const LIST: u16 = 80;

pub fn draw(app: &App, area: Rect, buf: &mut Buffer, now: Instant) -> Drawn {
    let note = app.note(now);
    if area.height < 3 {
        if let Some(note) = note {
            centred(buf, area, area.y, &vec![(note, app.theme.accent())]);
            return Drawn::default();
        }
        return view(app, area, buf, now);
    }
    let body = Rect {
        height: area.height - 2,
        ..area
    };
    if let Some(note) = note {
        centred(
            buf,
            area,
            area.y + area.height - 2,
            &vec![(note, app.theme.accent())],
        );
    }
    let keys = draw::hint_line(app, area.width.saturating_sub(2));
    centred(buf, area, area.y + area.height - 1, &keys);
    view(app, body, buf, now)
}

fn view(app: &App, area: Rect, buf: &mut Buffer, now: Instant) -> Drawn {
    let list = Rect {
        x: area.x + area.width.saturating_sub(LIST) / 2,
        width: area.width.min(LIST),
        y: area.y + u16::from(area.height > 4),
        height: area.height.saturating_sub(u16::from(area.height > 4)),
    };
    match app.view {
        View::Main => playing(app, area, buf, now),
        View::Queue => queue_view::draw(app, list, buf, true),
        View::Devices => devices_view::draw(app, list, buf),
        View::Search => return search_view::draw(app, list, buf),
        View::Help => draw::help(app, list, buf),
    }
    Drawn::default()
}

/// What plays, centred. Lines with a higher number go first when the window
/// is low.
fn playing(app: &App, area: Rect, buf: &mut Buffer, now: Instant) {
    let theme = &app.theme;
    let Some(status) = &app.status else {
        if app.down.is_none() && app.trouble.is_none() {
            let mid = area.y + area.height / 2;
            centred(buf, area, mid, &vec![("waiting…".into(), theme.dim())]);
        }
        return;
    };
    let cells = BAR.min(area.width.saturating_sub(4)).max(1);
    let device = vec![
        (draw::glyph(app).into(), theme.accent()),
        (format!("  {}   ", draw::device(app)), theme.text()),
        ("vol".into(), theme.dim()),
        (format!(" {}", draw::volume(app)), theme.text()),
    ];
    let blank = || Parts::new();
    let mut lines: Vec<(u8, Parts)> = Vec::new();
    match &status.track {
        Some(track) => {
            let year = track.year.map(|year| year.to_string()).unwrap_or_default();
            let by = draw::joined(&[clean(&track.artist), year]);
            lines.push((3, vec![(clean(&track.album), theme.strong())]));
            lines.push((4, vec![(by, theme.text())]));
            lines.push((5, blank()));
            let mut title = Parts::new();
            if let Some(n) = track.track_no {
                title.push((format!("{n}  "), theme.dim()));
            }
            title.push((clean(&track.title), theme.text()));
            lines.push((0, title));
            lines.push((1, draw::bar(app, cells, now)));
            let (at, length) = draw::times(app, now);
            let gap = usize::from(cells)
                .saturating_sub(at.len() + length.as_ref().map_or(0, String::len));
            let times = match length {
                Some(length) if gap > 0 => format!("{at}{}{length}", " ".repeat(gap)),
                Some(length) => format!("{at} / {length}"),
                None => at,
            };
            lines.push((2, vec![(times, theme.text())]));
        }
        None => lines.push((0, vec![("Nothing playing".into(), theme.dim())])),
    }
    lines.push((5, blank()));
    lines.push((1, device));
    while lines.len() > usize::from(area.height) {
        let most = lines.iter().map(|(rank, _)| *rank).max().unwrap_or(0);
        let last = lines
            .iter()
            .rposition(|(rank, _)| *rank == most)
            .unwrap_or(0);
        lines.remove(last);
    }
    let top = area.y + (area.height - lines.len() as u16) / 2;
    for (n, (_, parts)) in lines.iter().enumerate() {
        centred(buf, area, top + n as u16, parts);
    }
}
