//! The bytes the terminal sends: keys, and the answers to the screen's
//! questions.
//!
//! An answer is a control string (OSC, APC, DCS…) or a CSI sequence that no
//! key sends. Both are taken whole whenever they come, also late or with a
//! pause in the middle, so an answer never reads as keys. One that has begun
//! is waited for as long as the last answer is not here; Ctrl-C and Esc end it.

use std::time::Duration;

use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

/// After a lone Esc this long, it is the Esc key.
const ESC_WAIT: Duration = Duration::from_millis(50);
/// The same while an answer may begin with it.
const ANSWER_WAIT: Duration = Duration::from_secs(1);
/// A sequence that stops coming for this long is dropped.
const STRING_WAIT: Duration = Duration::from_millis(500);
/// Pasted text that stops coming for this long is whole.
const PASTE_WAIT: Duration = Duration::from_secs(2);
/// The longest answer or paste kept; the rest is dropped.
const MOST: usize = 4096;
const PASTE: &[u8] = b"\x1b[200~";
const PASTE_END: &[u8] = b"\x1b[201~";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum In {
    Key(KeyEvent),
    /// The terminal's background colour (OSC 11).
    Background(u8, u8, u8),
    /// The kitty graphics protocol answered.
    Kitty(bool),
    /// The answer to Device Attributes, which every terminal sends last.
    Attributes,
    /// Text that was pasted, as it came.
    Paste(String),
}

pub struct Parser {
    buf: Vec<u8>,
    /// The pasted text so far.
    paste: Option<Vec<u8>>,
    /// The last answer is not here yet.
    asked: bool,
    /// A lone ESC may be the start of an answer.
    patient: bool,
}

impl Default for Parser {
    fn default() -> Self {
        Self {
            buf: Vec::new(),
            paste: None,
            asked: true,
            patient: true,
        }
    }
}

enum Step {
    /// Needs more bytes.
    More,
    /// Takes this many bytes, and what they mean.
    Take(usize, Option<In>),
}

impl Parser {
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<In> {
        self.buf.extend_from_slice(bytes);
        let mut found = Vec::new();
        while !self.buf.is_empty() {
            if self.paste.is_some() {
                match self.pasted() {
                    Some(text) => found.push(text),
                    None => break,
                }
                continue;
            }
            if self.buf.starts_with(PASTE) {
                self.buf.drain(..PASTE.len());
                self.paste = Some(Vec::new());
                continue;
            }
            match step(&self.buf) {
                Step::More => {
                    if self.buf.len() > MOST {
                        // it goes on to its end, and so may half of that be here
                        let esc = self.buf.ends_with(b"\x1b");
                        self.buf.truncate(2);
                        self.buf.extend(esc.then_some(0x1b));
                    }
                    break;
                }
                Step::Take(n, what) => {
                    self.buf.drain(..n.max(1).min(self.buf.len()));
                    self.asked &= what != Some(In::Attributes);
                    found.extend(what);
                }
            }
        }
        found
    }

    /// The pasted text, once its end is here.
    fn pasted(&mut self) -> Option<In> {
        let text = self.paste.as_mut()?;
        let mut ends = self.buf.windows(PASTE_END.len());
        let end = ends.position(|at| at == PASTE_END);
        // the start of the end mark may be at the end
        let upto = end.unwrap_or(self.buf.len().saturating_sub(PASTE_END.len() - 1));
        text.extend(self.buf.drain(..upto));
        text.truncate(MOST);
        end?;
        self.buf.drain(..PASTE_END.len());
        let text = self.paste.take()?;
        Some(In::Paste(String::from_utf8_lossy(&text).into_owned()))
    }

    /// The terminal had long enough to begin its answers.
    pub fn hurry(&mut self) {
        self.patient = false;
    }

    /// An answer has begun, and goes on whenever it does.
    fn answering(&self) -> bool {
        let begun = matches!(self.buf[..], [0x1b, second, ..] if b"]_P^X[".contains(&second));
        self.asked && begun
    }

    /// How long to wait for more before [`Parser::idle`]; `None` when nothing
    /// waits.
    pub fn wait(&self) -> Option<Duration> {
        if self.paste.is_some() {
            return Some(PASTE_WAIT);
        }
        match self.buf.last()? {
            0x1b if self.buf.len() == 1 || self.answering() => {
                let patient = self.asked && self.patient;
                Some(if patient { ANSWER_WAIT } else { ESC_WAIT })
            }
            _ if self.answering() => None,
            _ => Some(STRING_WAIT),
        }
    }

    /// Nothing more came: a lone Esc is the key, anything else is dropped.
    pub fn idle(&mut self) -> Vec<In> {
        let buf = std::mem::take(&mut self.buf);
        if let Some(mut text) = self.paste.take() {
            text.extend(buf);
            return vec![In::Paste(String::from_utf8_lossy(&text).into_owned())];
        }
        if buf == [0x1b] {
            vec![In::Key(key(KeyCode::Esc))]
        } else {
            Vec::new()
        }
    }
}

fn key(code: KeyCode) -> KeyEvent {
    KeyEvent::new(code, KeyModifiers::NONE)
}

fn step(buf: &[u8]) -> Step {
    let Some(&first) = buf.first() else {
        return Step::More;
    };
    let code = match first {
        0x1b => return escape(buf),
        b'\r' | b'\n' => KeyCode::Enter,
        b'\t' => KeyCode::Tab,
        0x7f | 0x08 => KeyCode::Backspace,
        0x01..=0x1a => {
            let letter = char::from(b'a' + first - 1);
            let ctrl = KeyEvent::new(KeyCode::Char(letter), KeyModifiers::CONTROL);
            return Step::Take(1, Some(In::Key(ctrl)));
        }
        0x00..=0x1f => return Step::Take(1, None),
        _ => return text(buf),
    };
    Step::Take(1, Some(In::Key(key(code))))
}

/// One UTF-8 character.
fn text(buf: &[u8]) -> Step {
    let len = match buf[0] {
        0x00..=0x7f => 1,
        0xc0..=0xdf => 2,
        0xe0..=0xef => 3,
        0xf0..=0xf7 => 4,
        _ => return Step::Take(1, None),
    };
    if buf.len() < len {
        return Step::More;
    }
    match std::str::from_utf8(&buf[..len])
        .ok()
        .and_then(|s| s.chars().next())
    {
        Some(c) if !c.is_control() => Step::Take(len, Some(In::Key(key(KeyCode::Char(c))))),
        _ => Step::Take(1, None),
    }
}

fn escape(buf: &[u8]) -> Step {
    let Some(&second) = buf.get(1) else {
        return Step::More;
    };
    match second {
        // OSC, APC, DCS, PM, SOS
        b']' | b'_' | b'P' | b'^' | b'X' => string(buf),
        b'[' => csi(buf),
        b'O' => match buf.get(2) {
            None => Step::More,
            Some(b'A') => Step::Take(3, Some(In::Key(key(KeyCode::Up)))),
            Some(b'B') => Step::Take(3, Some(In::Key(key(KeyCode::Down)))),
            Some(b'C') => Step::Take(3, Some(In::Key(key(KeyCode::Right)))),
            Some(b'D') => Step::Take(3, Some(In::Key(key(KeyCode::Left)))),
            Some(b'H') => Step::Take(3, Some(In::Key(key(KeyCode::Home)))),
            Some(b'F') => Step::Take(3, Some(In::Key(key(KeyCode::End)))),
            Some(b'M') => Step::Take(3, Some(In::Key(key(KeyCode::Enter)))),
            Some(_) => Step::Take(3, None),
        },
        // Esc pressed twice
        0x1b => Step::Take(1, Some(In::Key(key(KeyCode::Esc)))),
        // Alt and a key: nothing here uses it
        _ => match text(&buf[1..]) {
            Step::More => Step::More,
            Step::Take(n, _) => Step::Take(1 + n, None),
        },
    }
}

/// A control string, up to BEL or ST.
fn string(buf: &[u8]) -> Step {
    for (at, &b) in buf.iter().enumerate().skip(2) {
        match b {
            0x07 => return Step::Take(at + 1, answer(&buf[..at])),
            // Ctrl-C ends it, and counts
            0x03 => return Step::Take(at, None),
            0x1b => match buf.get(at + 1) {
                None => return Step::More,
                Some(b'\\') => return Step::Take(at + 2, answer(&buf[..at])),
                // a new sequence: this one was cut off
                Some(_) => return Step::Take(at, None),
            },
            _ => {}
        }
    }
    Step::More
}

/// What a control string without its terminator says.
fn answer(string: &[u8]) -> Option<In> {
    let text = std::str::from_utf8(&string[2..]).ok()?;
    if let Some(colour) = text.strip_prefix("11;") {
        let (r, g, b) = rgb(colour)?;
        return Some(In::Background(r, g, b));
    }
    if string[1] == b'_' && text.starts_with('G') {
        let (_, message) = text.split_once(';')?;
        return Some(In::Kitty(message == "OK"));
    }
    None
}

/// `rgb:RRRR/GGGG/BBBB`, also with 1 to 4 digits each, or `rgba:`.
fn rgb(colour: &str) -> Option<(u8, u8, u8)> {
    let values = colour
        .strip_prefix("rgb:")
        .or_else(|| colour.strip_prefix("rgba:"))?;
    let mut parts = values.split('/').map(|part| {
        let digits = part.len();
        let value = u32::from_str_radix(part, 16).ok()?;
        let most = 16u32.checked_pow(digits as u32)?.checked_sub(1)?;
        (1..=4)
            .contains(&digits)
            .then(|| (value * 255 / most) as u8)
    });
    Some((parts.next()??, parts.next()??, parts.next()??))
}

fn csi(buf: &[u8]) -> Step {
    for (at, &b) in buf.iter().enumerate().skip(2) {
        match b {
            0x20..=0x3f => {}
            0x40..=0x7e => return Step::Take(at + 1, csi_key(&buf[2..at], b)),
            // not a sequence after all
            _ => return Step::Take(at, None),
        }
    }
    Step::More
}

fn csi_key(params: &[u8], last: u8) -> Option<In> {
    if params.first() == Some(&b'?') {
        return (last == b'c').then_some(In::Attributes);
    }
    let params = std::str::from_utf8(params).ok()?;
    let mut numbers = params.split(';');
    let first = numbers.next().unwrap_or_default();
    // with a modifier: none of those are used here
    if numbers.next().is_some_and(|modifier| modifier != "1") {
        return None;
    }
    let code = match (first, last) {
        (_, b'A') => KeyCode::Up,
        (_, b'B') => KeyCode::Down,
        (_, b'C') => KeyCode::Right,
        (_, b'D') => KeyCode::Left,
        (_, b'H') => KeyCode::Home,
        (_, b'F') => KeyCode::End,
        (_, b'Z') => KeyCode::BackTab,
        ("1" | "7", b'~') => KeyCode::Home,
        ("4" | "8", b'~') => KeyCode::End,
        ("3", b'~') => KeyCode::Delete,
        ("5", b'~') => KeyCode::PageUp,
        ("6", b'~') => KeyCode::PageDown,
        _ => return None,
    };
    Some(In::Key(key(code)))
}
