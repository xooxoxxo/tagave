//! The cover: read and decoded with limits (it is the server's data), and
//! shown with the kitty or iTerm2 image protocol, or as half-blocks.
//!
//! Neither protocol gets the server's bytes: both get pixels decoded here,
//! kitty as RGB and iTerm2 as an uncompressed BMP.

use std::fs::File;
use std::io::{Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use ratatui::buffer::Buffer;
use ratatui::layout::Rect;

use super::theme::Theme;

/// The largest file read: the daemon keeps no larger one.
pub const MAX_FILE: u64 = 2 << 20;
/// The largest side decoded. The server's covers have 300 pixels.
pub const MAX_SIDE: u16 = 2048;
/// A file with more scans than this takes too long to decode.
const MAX_SCANS: usize = 64;
/// The most pixels sent to the terminal on a side: what the server's covers
/// have. More would hold up the keys over a slow ssh connection.
const MAX_SENT: u32 = 300;
/// Bytes of base64 in one kitty message.
const CHUNK: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Protocol {
    Kitty,
    Iterm,
    Blocks,
    /// No art: `NO_COLOR`.
    Off,
}

/// A decoded cover.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Cover {
    pub width: u32,
    pub height: u32,
    /// RGB, row by row.
    pub rgb: Vec<u8>,
}

/// Reads and decodes the file the daemon named.
pub fn read(path: &Path) -> Option<Cover> {
    let file = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_FILE + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_FILE {
        return None;
    }
    decode(&bytes)
}

/// `None` for anything but a JPEG of at most [`MAX_SIDE`] on a side.
pub fn decode(bytes: &[u8]) -> Option<Cover> {
    let scans = bytes
        .windows(2)
        .filter(|pair| *pair == [0xff, 0xda])
        .count();
    if !bytes.starts_with(&[0xff, 0xd8, 0xff]) || scans > MAX_SCANS {
        return None;
    }
    // the decoder may panic on a broken file
    catch_unwind(AssertUnwindSafe(|| decode_jpeg(bytes))).ok()?
}

fn decode_jpeg(bytes: &[u8]) -> Option<Cover> {
    let mut decoder = jpeg_decoder::Decoder::new(bytes);
    decoder.read_info().ok()?;
    let info = decoder.info()?;
    let (w, h) = (info.width, info.height);
    if w == 0 || h == 0 || w > MAX_SIDE || h > MAX_SIDE {
        return None;
    }
    // fewer pixels, at no cost: the decoder scales by 1/2, 1/4 or 1/8
    let (w, h) = decoder.scale(MAX_SENT as u16, MAX_SENT as u16).ok()?;
    let side = usize::from(MAX_SIDE);
    decoder.set_max_decoding_buffer_size(side * side * 4);
    let pixels = decoder.decode().ok()?;
    let count = usize::from(w) * usize::from(h);
    use jpeg_decoder::PixelFormat;
    let rgb = match decoder.info()?.pixel_format {
        PixelFormat::RGB24 => pixels,
        PixelFormat::L8 => pixels.iter().flat_map(|&v| [v, v, v]).collect(),
        PixelFormat::L16 => pixels.chunks(2).flat_map(|v| [v[0], v[0], v[0]]).collect(),
        // as Adobe writes it, inverted
        PixelFormat::CMYK32 => pixels
            .chunks(4)
            .flat_map(|p| {
                let k = u16::from(p[3]);
                [0, 1, 2].map(|i| (u16::from(p[i]) * k / 255) as u8)
            })
            .collect(),
    };
    (rgb.len() == count * 3).then_some(Cover {
        width: u32::from(w),
        height: u32::from(h),
        rgb,
    })
}

impl Cover {
    /// The cover at `w` × `h`, each pixel the mean of what it covers.
    pub fn scale(&self, w: u32, h: u32) -> Vec<u8> {
        let (w, h) = (w.max(1), h.max(1));
        let mut out = Vec::with_capacity((w * h * 3) as usize);
        for y in 0..h {
            let (y0, y1) = span(y, h, self.height);
            for x in 0..w {
                let (x0, x1) = span(x, w, self.width);
                let mut sum = [0u64; 3];
                for sy in y0..y1 {
                    for sx in x0..x1 {
                        let at = ((sy * self.width + sx) * 3) as usize;
                        for (c, total) in sum.iter_mut().enumerate() {
                            *total += u64::from(self.rgb[at + c]);
                        }
                    }
                }
                let n = u64::from((y1 - y0) * (x1 - x0)).max(1);
                out.extend(sum.map(|total| (total / n) as u8));
            }
        }
        out
    }

    /// Columns and rows that show it whole, in `room`. `cell`: a cell's width
    /// and height in pixels.
    pub fn cells(&self, room: (u16, u16), cell: (u16, u16)) -> (u16, u16) {
        let (cw, ch) = (f64::from(cell.0.max(1)), f64::from(cell.1.max(1)));
        let aspect = f64::from(self.width) / f64::from(self.height);
        let mut rows = f64::from(room.1);
        let mut cols = (rows * ch * aspect / cw).round();
        if cols > f64::from(room.0) {
            cols = f64::from(room.0);
            rows = (cols * cw / aspect / ch).round();
        }
        (cols.max(1.0) as u16, rows.max(1.0) as u16)
    }
}

/// The source pixels behind one of `parts` output pixels.
fn span(at: u32, parts: u32, size: u32) -> (u32, u32) {
    let from = (u64::from(at) * u64::from(size) / u64::from(parts)) as u32;
    let to = (u64::from(at + 1) * u64::from(size) / u64::from(parts)) as u32;
    (from.min(size - 1), to.max(from + 1).min(size))
}

/// Half-blocks: two pixels a cell, the upper one in front.
pub fn blocks(cover: &Cover, area: Rect, buf: &mut Buffer, theme: &Theme) {
    let pixels = cover.scale(u32::from(area.width), u32::from(area.height) * 2);
    let width = usize::from(area.width);
    let at = |x: usize, y: usize| {
        let i = (y * width + x) * 3;
        (pixels[i], pixels[i + 1], pixels[i + 2])
    };
    for row in 0..usize::from(area.height) {
        for col in 0..width {
            let position = (area.x + col as u16, area.y + row as u16);
            if let Some(cell) = buf.cell_mut(position) {
                cell.set_char('▀')
                    .set_fg(theme.pixel(at(col, row * 2)))
                    .set_bg(theme.pixel(at(col, row * 2 + 1)));
            }
        }
    }
}

/// The pixels sent for `area`: as many as its cells have, at most
/// [`MAX_SENT`] on a side.
fn sent(area: Rect, cell: (u16, u16)) -> (u32, u32) {
    let w = u32::from(area.width) * u32::from(cell.0.max(1));
    let h = u32::from(area.height) * u32::from(cell.1.max(1));
    let most = w.max(h).max(1);
    let shrink = |side: u32| (side * MAX_SENT.min(most) / most).max(1);
    (shrink(w), shrink(h))
}

/// Places the cover in `area` with the kitty protocol, as image `id`. The
/// cursor stays where it was; the terminal answers nothing.
pub fn kitty(cover: &Cover, id: u32, area: Rect, cell: (u16, u16)) -> Vec<u8> {
    let (w, h) = sent(area, cell);
    let data = STANDARD.encode(cover.scale(w, h));
    let mut out = format!("\x1b7\x1b[{};{}H", area.y + 1, area.x + 1).into_bytes();
    let chunks: Vec<_> = data.as_bytes().chunks(CHUNK).collect();
    for (n, chunk) in chunks.iter().enumerate() {
        let more = u8::from(n + 1 < chunks.len());
        let head = if n == 0 {
            format!(
                "a=T,f=24,s={w},v={h},i={id},q=2,C=1,c={},r={},m={more}",
                area.width, area.height
            )
        } else {
            format!("q=2,m={more}")
        };
        out.extend_from_slice(format!("\x1b_G{head};").as_bytes());
        out.extend_from_slice(chunk);
        out.extend_from_slice(b"\x1b\\");
    }
    out.extend_from_slice(b"\x1b8");
    out
}

/// Takes image `id` off the screen.
pub fn kitty_delete(id: u32) -> Vec<u8> {
    format!("\x1b_Ga=d,d=I,i={id},q=2\x1b\\").into_bytes()
}

/// Places the cover in `area` with iTerm2's protocol.
pub fn iterm(cover: &Cover, area: Rect, cell: (u16, u16)) -> Vec<u8> {
    let (w, h) = sent(area, cell);
    let bmp = bmp(&cover.scale(w, h), w, h);
    let mut out = format!("\x1b7\x1b[{};{}H", area.y + 1, area.x + 1).into_bytes();
    let _ = write!(
        out,
        "\x1b]1337;File=inline=1;size={};width={};height={};preserveAspectRatio=0:{}\x07",
        bmp.len(),
        area.width,
        area.height,
        STANDARD.encode(&bmp)
    );
    out.extend_from_slice(b"\x1b8");
    out
}

/// An uncompressed 24-bit BMP, rows from the bottom.
fn bmp(rgb: &[u8], w: u32, h: u32) -> Vec<u8> {
    let row = (w * 3).div_ceil(4) * 4;
    let size = 54 + row * h;
    let mut out = Vec::with_capacity(size as usize);
    out.extend_from_slice(b"BM");
    for value in [size, 0, 54, 40] {
        out.extend_from_slice(&value.to_le_bytes());
    }
    out.extend_from_slice(&w.to_le_bytes());
    out.extend_from_slice(&h.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&24u16.to_le_bytes());
    for value in [0u32, row * h, 2835, 2835, 0, 0] {
        out.extend_from_slice(&value.to_le_bytes());
    }
    for y in (0..h).rev() {
        let start = (y * w * 3) as usize;
        let line = &rgb[start..start + (w * 3) as usize];
        out.extend(line.chunks(3).flat_map(|p| [p[2], p[1], p[0]]));
        out.resize(out.len() + (row - w * 3) as usize, 0);
    }
    out
}
