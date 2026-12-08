//! Colours: the accent, and the dim, ink and background values of the design
//! system, for a dark or a light terminal. `[theme] accent`, `dim` and `bg`
//! take `#rrggbb`; `bg = "none"` keeps the terminal's own background.

use ratatui::style::{Color, Modifier, Style};

/// What the terminal can show.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Depth {
    /// 24-bit colour.
    True,
    /// The 256-colour palette.
    Palette,
    /// `NO_COLOR`.
    None,
}

impl Depth {
    /// From `NO_COLOR` and `COLORTERM`.
    pub fn of(no_color: Option<&str>, colorterm: Option<&str>) -> Self {
        if no_color.is_some_and(|set| !set.is_empty()) {
            Self::None
        } else if matches!(colorterm, Some("truecolor" | "24bit")) {
            Self::True
        } else {
            Self::Palette
        }
    }
}

type Rgb = (u8, u8, u8);

const DARK: Palette = Palette {
    accent: (0xe8, 0xa3, 0x3d),
    ink: (0xe7, 0xed, 0xf2),
    dim: (0x87, 0x95, 0xa2),
    bg: (0x0d, 0x11, 0x15),
};

/// The accent is darkened on a light background, where it would be hard to
/// read: the design system's warning colour.
const LIGHT: Palette = Palette {
    accent: (0x9a, 0x6a, 0x12),
    ink: (0x16, 0x20, 0x2a),
    dim: (0x66, 0x71, 0x7d),
    bg: (0xf6, 0xf8, 0xfa),
};

struct Palette {
    accent: Rgb,
    ink: Rgb,
    dim: Rgb,
    bg: Rgb,
}

/// `[theme]` as set.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Colours {
    pub accent: Option<String>,
    pub dim: Option<String>,
    pub bg: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Theme {
    pub depth: Depth,
    accent: Color,
    ink: Color,
    dim: Color,
    bg: Color,
}

impl Default for Theme {
    fn default() -> Self {
        Self::new(false, Depth::True, &Colours::default()).0
    }
}

impl Theme {
    /// `light`: the terminal's background is light. Also returns what is
    /// wrong with `set`.
    pub fn new(light: bool, depth: Depth, set: &Colours) -> (Self, Vec<String>) {
        let mut wrong = Vec::new();
        let mut read = |key: &str, value: &Option<String>| match value.as_deref().map(str::trim) {
            None | Some("") => None,
            Some(text) => {
                let rgb = hex(text);
                if rgb.is_none() && !(key == "bg" && text == "none") {
                    wrong.push(format!("theme.{key}: #rrggbb"));
                }
                Some(rgb)
            }
        };
        let (accent, dim, bg) = (
            read("accent", &set.accent),
            read("dim", &set.dim),
            read("bg", &set.bg),
        );
        // a background that is set decides between light and dark
        let light = match bg {
            Some(Some((r, g, b))) => luma(r, g, b) > 0.5,
            _ => light,
        };
        let palette = if light { LIGHT } else { DARK };
        let colour = |rgb: Rgb| match depth {
            Depth::True => Color::Rgb(rgb.0, rgb.1, rgb.2),
            Depth::Palette => Color::Indexed(nearest(rgb)),
            Depth::None => Color::Reset,
        };
        let pick = |set: Option<Option<Rgb>>, own: Rgb| colour(set.flatten().unwrap_or(own));
        let theme = Self {
            depth,
            accent: pick(accent, palette.accent),
            ink: colour(palette.ink),
            dim: pick(dim, palette.dim),
            bg: match bg {
                // `none`, or a value that is wrong: the terminal's own
                Some(None) => Color::Reset,
                _ => pick(bg, palette.bg),
            },
        };
        (theme, wrong)
    }

    pub fn colour(&self) -> bool {
        self.depth != Depth::None
    }

    pub fn base(&self) -> Style {
        Style::new().fg(self.ink).bg(self.bg)
    }

    pub fn text(&self) -> Style {
        Style::new().fg(self.ink)
    }

    pub fn strong(&self) -> Style {
        self.text().add_modifier(Modifier::BOLD)
    }

    pub fn dim(&self) -> Style {
        if self.colour() {
            Style::new().fg(self.dim)
        } else {
            Style::new().add_modifier(Modifier::DIM)
        }
    }

    pub fn accent(&self) -> Style {
        if self.colour() {
            Style::new().fg(self.accent)
        } else {
            Style::new().add_modifier(Modifier::BOLD)
        }
    }

    /// The marked row of a list.
    pub fn marked(&self) -> Style {
        Style::new().add_modifier(Modifier::REVERSED)
    }

    /// A colour of the cover, as this terminal shows it.
    pub fn pixel(&self, (r, g, b): Rgb) -> Color {
        match self.depth {
            Depth::True => Color::Rgb(r, g, b),
            Depth::Palette => Color::Indexed(nearest((r, g, b))),
            Depth::None => Color::Reset,
        }
    }
}

/// `#rrggbb`.
fn hex(text: &str) -> Option<Rgb> {
    let digits = text.strip_prefix('#')?;
    if digits.len() != 6 || !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let byte = |at: usize| u8::from_str_radix(&digits[at..at + 2], 16).ok();
    Some((byte(0)?, byte(2)?, byte(4)?))
}

/// 0 is black, 1 is white.
pub fn luma(r: u8, g: u8, b: u8) -> f32 {
    (0.2126 * f32::from(r) + 0.7152 * f32::from(g) + 0.0722 * f32::from(b)) / 255.0
}

/// The closest of the 6×6×6 cube and the grey ramp (16 to 255): the first 16
/// differ from terminal to terminal.
pub fn nearest((r, g, b): Rgb) -> u8 {
    const LEVELS: [u8; 6] = [0, 95, 135, 175, 215, 255];
    let step = |v: u8| {
        let at = LEVELS
            .iter()
            .enumerate()
            .min_by_key(|(_, level)| level.abs_diff(v));
        at.map_or(0, |(at, _)| at)
    };
    let (ri, gi, bi) = (step(r), step(g), step(b));
    let cube = (LEVELS[ri], LEVELS[gi], LEVELS[bi]);
    let mean = (u16::from(r) + u16::from(g) + u16::from(b)) / 3;
    let grey_at = (mean.saturating_sub(3) / 10).min(23) as u8;
    let grey = 8 + 10 * grey_at;
    let distance = |(x, y, z): Rgb| {
        let d = |a: u8, b: u8| i32::from(a.abs_diff(b)).pow(2);
        d(x, r) + d(y, g) + d(z, b)
    };
    if distance((grey, grey, grey)) < distance(cube) {
        232 + grey_at
    } else {
        16 + 36 * ri as u8 + 6 * gi as u8 + bi as u8
    }
}
