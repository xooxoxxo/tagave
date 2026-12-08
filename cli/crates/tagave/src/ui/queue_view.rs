//! The queue: `▶` on the entry that plays, the marked one reversed.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;

use super::app::App;
use super::draw::{Parts, centred, put};
use crate::out::{clean, clock};
use crate::pick::{columns, cut};

/// `focused`: the keys go to the queue, so its mark shows.
pub fn draw(app: &App, area: Rect, buf: &mut Buffer, focused: bool) {
    let theme = &app.theme;
    let items = &app.queue.items;
    if area.height == 0 || area.width == 0 {
        return;
    }
    if items.is_empty() {
        let text = if app.down.is_none() {
            "Queue empty"
        } else {
            ""
        };
        centred(buf, area, area.y, &vec![(text.into(), theme.dim())]);
        return;
    }
    let rows = usize::from(area.height);
    let marked = app.queue_cursor();
    let playing = usize::try_from(app.queue.index).ok();
    // the marked entry when the keys are here, else the one that plays
    let keep = if focused {
        marked
    } else {
        playing.unwrap_or(0)
    };
    let top = keep
        .saturating_sub(rows / 2)
        .min(items.len().saturating_sub(rows));
    let digits = items.len().to_string().len();
    let width = usize::from(area.width);
    for (row, (n, track)) in items.iter().enumerate().skip(top).take(rows).enumerate() {
        let length = track.duration_ms.map(clock).unwrap_or_default();
        let front = 3 + digits + 2;
        let room = width.saturating_sub(front + length.len() + 2);
        let (title, artist) = (clean(&track.title), clean(&track.artist));
        // the artist when there is room for both
        let (title_room, artist_room) = if room >= 40 && !artist.is_empty() {
            let artist_room = (room / 3).min(columns(&artist));
            (room - artist_room - 2, artist_room)
        } else {
            (room, 0)
        };
        let title = cut(&title, title_room);
        let artist = cut(&artist, artist_room);
        let blanks = |room: usize, text: &str| " ".repeat(room.saturating_sub(columns(text)));
        let after = blanks(title_room, &title);
        let mut parts: Parts = vec![
            (
                if Some(n) == playing { "▶  " } else { "   " }.into(),
                theme.accent(),
            ),
            (format!("{:>digits$}  ", n + 1), theme.dim()),
            (
                title,
                if Some(n) == playing {
                    theme.strong()
                } else {
                    theme.text()
                },
            ),
        ];
        parts.push((after, theme.text()));
        if artist_room > 0 {
            let after = blanks(artist_room, &artist);
            parts.push(("  ".into(), theme.text()));
            parts.push((artist, theme.dim()));
            parts.push((after, theme.text()));
        }
        parts.push((format!("  {length}"), theme.dim()));
        let y = area.y + row as u16;
        put(buf, area.x, y, area.width, &parts);
        if focused && n == marked {
            let line = Rect {
                y,
                height: 1,
                ..area
            };
            buf.set_style(line, theme.marked());
        }
    }
}
