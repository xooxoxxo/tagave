//! Search: a field, then the same list as `tagave search` and the pick list.
//! Typed keys are text, `q` too, until Enter.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use unicode_segmentation::UnicodeSegmentation;

use super::app::App;
use super::draw::{Drawn, put};
use crate::out::clean;
use crate::pick::{self, columns};

pub fn draw(app: &App, area: Rect, buf: &mut Buffer) -> Drawn {
    let theme = &app.theme;
    let search = &app.search;
    if area.height == 0 || area.width < 3 {
        return Drawn::default();
    }
    // the end of a long query, where the typing is
    let room = usize::from(area.width) - 3;
    let text = clean(&search.text);
    let mut rest = text.graphemes(true);
    while columns(rest.as_str()) > room {
        rest.next();
    }
    let shown = rest.as_str();
    put(
        buf,
        area.x,
        area.y,
        area.width,
        &vec![("/ ".into(), theme.accent()), (shown.into(), theme.text())],
    );
    let cursor = search
        .typing
        .then(|| (area.x + 2 + columns(shown) as u16, area.y));
    let below = |row: u16| area.y + row < area.y + area.height;
    if search.waiting && below(2) {
        put(
            buf,
            area.x,
            area.y + 2,
            area.width,
            &vec![("waiting…".into(), theme.dim())],
        );
    } else if let Some(results) = &search.results
        && below(2)
    {
        if results.is_empty() {
            put(
                buf,
                area.x,
                area.y + 2,
                area.width,
                &vec![("No match".into(), theme.dim())],
            );
        }
        let lines = pick::list(results, Some(area.width));
        let room = usize::from(area.height.saturating_sub(2));
        for (row, line) in lines.iter().enumerate().take(room) {
            let y = area.y + 2 + row as u16;
            put(
                buf,
                area.x,
                y,
                area.width,
                &vec![(line.clone(), theme.text())],
            );
            if !search.typing && row == search.at {
                buf.set_style(
                    Rect {
                        y,
                        height: 1,
                        ..area
                    },
                    theme.marked(),
                );
            }
        }
    }
    Drawn { cursor, art: None }
}
