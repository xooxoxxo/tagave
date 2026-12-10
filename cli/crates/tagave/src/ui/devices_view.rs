//! The person's devices, as `tagave devices` lists them.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;

use super::app::App;
use super::draw::{centred, put};
use crate::out;

pub fn draw(app: &App, area: Rect, buf: &mut Buffer) {
    let theme = &app.theme;
    if area.height == 0 || area.width == 0 {
        return;
    }
    if app.devices.is_empty() {
        let text = if app.down.is_none() { "waiting…" } else { "" };
        centred(buf, area, area.y, &vec![(text.into(), theme.dim())]);
        return;
    }
    let rows: Vec<_> = app.devices.iter().map(out::device_row).collect();
    let lines = out::table(&rows, Some(area.width));
    let height = usize::from(area.height);
    let top = app
        .device_at
        .saturating_sub(height / 2)
        .min(lines.len().saturating_sub(height));
    for (row, (n, line)) in lines.iter().enumerate().skip(top).take(height).enumerate() {
        let y = area.y + row as u16;
        put(
            buf,
            area.x,
            y,
            area.width,
            &vec![(line.clone(), theme.text())],
        );
        if n == app.device_at {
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
