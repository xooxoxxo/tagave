//! Reads a secret without showing it. It is never an argument: other people
//! on the machine can read those.

use std::io::{self, IsTerminal, Write};

use crossterm::event::{self, Event, KeyCode, KeyEventKind, KeyModifiers};
use tagave_api::Secret;

use crate::out::Failure;
use crate::pick::Raw;

/// Asks on the terminal, or takes the first line of a pipe.
pub fn read(label: &str) -> Result<Secret, Failure> {
    let failed = |err: io::Error| Failure::new(format!("{label}: {err}"));
    let mut text = String::new();
    if io::stdin().is_terminal() {
        let _raw = Raw::new().map_err(failed)?;
        let _ = write!(io::stderr(), "{label} › ");
        typed(&mut text).map_err(failed)?;
    } else {
        io::stdin().read_line(&mut text).map_err(failed)?;
    }
    match text.trim() {
        "" => Err(Failure::new(format!("{label}: missing"))),
        secret => Ok(Secret::new(secret)),
    }
}

/// Leaves `text` empty after Esc or Ctrl-C.
fn typed(text: &mut String) -> io::Result<()> {
    loop {
        let key = match event::read()? {
            Event::Key(key) if key.kind != KeyEventKind::Release => key,
            _ => continue,
        };
        let held = key.modifiers & (KeyModifiers::CONTROL | KeyModifiers::ALT);
        match key.code {
            KeyCode::Enter => return Ok(()),
            // a pasted line feed
            KeyCode::Char('j') if held == KeyModifiers::CONTROL => return Ok(()),
            KeyCode::Char('c') if held == KeyModifiers::CONTROL => break,
            KeyCode::Esc => break,
            KeyCode::Backspace => {
                text.pop();
            }
            KeyCode::Char(c) if held.is_empty() => text.push(c),
            _ => {}
        }
    }
    text.clear();
    Ok(())
}
