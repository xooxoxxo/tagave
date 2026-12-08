//! Panes: what plays on the left, with its cover; the queue on the right, or
//! the devices, search or keys when asked for; devices in the status line.

use std::time::Instant;

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Widget};
use unicode_width::UnicodeWidthStr;

use super::app::{App, View};
use super::art::{self, Protocol};
use super::draw::{self, Drawn, Parts, put};
use super::{devices_view, queue_view, search_view};
use crate::out::clean;

pub fn draw(app: &App, area: Rect, buf: &mut Buffer, now: Instant) -> Drawn {
    let theme = &app.theme;
    let body = Rect {
        height: area.height - 1,
        ..area
    };
    let left_width = (area.width - 1) / 2;
    let left = Rect {
        width: left_width,
        ..body
    };
    let right = Rect {
        x: area.x + left_width + 1,
        width: area.width - left_width - 1,
        ..body
    };
    let frame = |title: &str| {
        let block = Block::bordered().border_style(theme.dim());
        if title.is_empty() {
            block
        } else {
            let title = Line::from(vec![
                Span::styled(" ", theme.dim()),
                Span::styled(title.to_owned(), theme.strong()),
                Span::styled(" ", theme.dim()),
            ]);
            block.title(title)
        }
    };
    frame("").render(left, buf);
    let art = playing(app, inner(left, 2), buf, now);

    let title = match app.view {
        View::Main | View::Queue => "Queue",
        View::Devices => "Devices",
        View::Search => "Search",
        View::Help => "Keys",
    };
    frame(title).render(right, buf);
    let list = inner(right, 1);
    let mut drawn = match app.view {
        View::Main | View::Queue => {
            queue_view::draw(app, list, buf, app.view == View::Queue);
            Drawn::default()
        }
        View::Devices => {
            devices_view::draw(app, list, buf);
            Drawn::default()
        }
        View::Search => search_view::draw(app, list, buf),
        View::Help => {
            draw::help(app, list, buf);
            Drawn::default()
        }
    };
    status(app, area, right.x, buf, now);
    drawn.art = art;
    drawn
}

/// Inside the frame, `pad` blanks from its sides.
fn inner(frame: Rect, pad: u16) -> Rect {
    Rect {
        x: frame.x + 1 + pad,
        y: frame.y + 1,
        width: frame.width.saturating_sub(2 + 2 * pad),
        height: frame.height.saturating_sub(2),
    }
}

/// The cover, and below it the track. Returns where an image protocol places
/// the cover.
fn playing(app: &App, area: Rect, buf: &mut Buffer, now: Instant) -> Option<Rect> {
    let theme = &app.theme;
    let Some(status) = &app.status else {
        return None;
    };
    let Some(track) = &status.track else {
        put(
            buf,
            area.x,
            area.y,
            area.width,
            &vec![("Nothing playing".into(), theme.dim())],
        );
        return None;
    };
    let art_rows = area.height.saturating_sub(4);
    let mut placed = None;
    if art_rows >= 2
        && let Some((_, cover)) = &app.cover
    {
        let (cols, rows) = cover.cells((area.width, art_rows), app.cell);
        let spot = Rect {
            width: cols,
            height: rows,
            ..area
        };
        match app.look.art {
            Protocol::Blocks => art::blocks(cover, spot, buf, theme),
            Protocol::Kitty | Protocol::Iterm => placed = Some(spot),
            Protocol::Off => {}
        }
    }
    let top = if art_rows >= 2 {
        area.y + art_rows + 1
    } else {
        area.y
    };
    let lines = [
        vec![(clean(&track.title), theme.strong())],
        vec![(
            draw::joined(&[clean(&track.artist), clean(&track.album)]),
            theme.text(),
        )],
    ];
    for (n, parts) in lines.iter().enumerate() {
        if top + (n as u16) < area.y + area.height {
            put(buf, area.x, top + n as u16, area.width, parts);
        }
    }
    let bar_row = top + 2;
    if bar_row < area.y + area.height {
        let (at, _) = draw::times(app, now);
        let cells = area.width.saturating_sub(at.width() as u16 + 1);
        let mut parts = draw::bar(app, cells, now);
        parts.push((format!(" {at}"), theme.text()));
        put(buf, area.x, bar_row, area.width, &parts);
    }
    placed
}

/// `▶ This terminal · vol 70`, and the other devices or what went wrong.
fn status(app: &App, area: Rect, right: u16, buf: &mut Buffer, now: Instant) {
    let theme = &app.theme;
    let y = area.y + area.height - 1;
    let room = right.saturating_sub(area.x + 2);
    if app.status.is_some() {
        let parts: Parts = vec![
            (draw::glyph(app).into(), theme.accent()),
            (format!(" {} · ", draw::device(app)), theme.text()),
            ("vol".into(), theme.dim()),
            (format!(" {}", draw::volume(app)), theme.text()),
        ];
        put(buf, area.x + 1, y, room, &parts);
    }
    let room = (area.x + area.width).saturating_sub(right + 1);
    let parts = match app.note(now) {
        Some(note) => vec![(note, theme.accent())],
        None => {
            let shown = app.status.as_ref().map(|status| status.device.id.clone());
            let others = app.devices.iter().filter(|device| {
                device.online
                    && Some(&device.id) != shown.as_ref()
                    && !(device.here && shown.is_none())
            });
            let names: Vec<_> = others.map(|device| clean(&device.name)).collect();
            if names.is_empty() {
                return;
            }
            vec![
                ("devices: ".into(), theme.dim()),
                (names.join(" · "), theme.text()),
            ]
        }
    };
    put(buf, right, y, room, &parts);
}
