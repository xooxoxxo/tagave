//! What each key does, and `[keys]` in the config.
//!
//! A setting names an action and one or more keys, separated by blanks:
//! `next = "n"`, `louder = "+ ="`. A key is a character, a name (`space`,
//! `tab`, `enter`, `left`, `right`, `up`, `down`, `backspace`, `home`, `end`,
//! `pageup`, `pagedown`) or `ctrl-` and a letter. Esc and Ctrl-C always work.

use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Toggle,
    Next,
    Previous,
    Forward,
    Back,
    Louder,
    Quieter,
    Search,
    Queue,
    Devices,
    Layout,
    Help,
    Leave,
    Up,
    Down,
    Select,
    Remove,
    MoveDown,
    MoveUp,
    Here,
}

/// Where a key is pressed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scope {
    Main,
    Queue,
    Devices,
    Results,
    Help,
}

impl Scope {
    const ALL: [Self; 5] = [
        Self::Main,
        Self::Queue,
        Self::Devices,
        Self::Results,
        Self::Help,
    ];
}

/// Action, its name in `[keys]`, its keys, and its line in the key list.
const ACTIONS: [(Action, &str, &str, &str); 20] = [
    (Action::Toggle, "toggle", "space", "play or pause"),
    (Action::Next, "next", "n", "next"),
    (Action::Previous, "prev", "p", "previous"),
    (Action::Forward, "forward", "right", "10 s on"),
    (Action::Back, "back", "left", "10 s back"),
    (Action::Louder, "louder", "+ =", "louder"),
    (Action::Quieter, "quieter", "-", "quieter"),
    (Action::Search, "search", "/", "search"),
    (Action::Queue, "queue", "tab", "queue"),
    (Action::Devices, "devices", "v", "devices"),
    (Action::Layout, "layout", "L", "layout"),
    (Action::Help, "help", "?", "keys"),
    (Action::Leave, "quit", "q", "leave"),
    (Action::Up, "up", "up k", "up"),
    (Action::Down, "down", "down j", "down"),
    (Action::Select, "select", "enter", "play"),
    (Action::Remove, "remove", "d", "remove"),
    (Action::MoveDown, "move_down", "J", "move down"),
    (Action::MoveUp, "move_up", "K", "move up"),
    (Action::Here, "here", "h", "play here"),
];

impl Action {
    pub const ALL: [Self; 20] = {
        let mut all = [Self::Toggle; 20];
        let mut at = 0;
        while at < 20 {
            all[at] = ACTIONS[at].0;
            at += 1;
        }
        all
    };

    /// Some only in a list; the key list scrolls.
    fn applies(self, scope: Scope) -> bool {
        let list = matches!(scope, Scope::Queue | Scope::Devices | Scope::Results);
        match self {
            Self::Up | Self::Down => list || scope == Scope::Help,
            Self::Select => list,
            Self::Remove | Self::MoveDown | Self::MoveUp => scope == Scope::Queue,
            Self::Here => scope == Scope::Devices,
            _ => true,
        }
    }

    pub fn name(self) -> &'static str {
        ACTIONS
            .iter()
            .find(|entry| entry.0 == self)
            .map_or("", |entry| entry.1)
    }
}

/// Every action with its keys. Set keys come before the defaults.
#[derive(Clone, Debug)]
pub struct Keys {
    bound: Vec<(KeyEvent, Action, bool)>,
}

impl Default for Keys {
    fn default() -> Self {
        Self::new(&[]).0
    }
}

impl Keys {
    /// `set` is `[keys]`: name and value. Also returns what is wrong with it.
    pub fn new(set: &[(String, String)]) -> (Self, Vec<String>) {
        let mut bound = Vec::new();
        let mut wrong = Vec::new();
        for (name, value) in set {
            let Some(entry) = ACTIONS.iter().find(|entry| entry.1 == name) else {
                wrong.push(format!("keys.{name}: unknown action"));
                continue;
            };
            match parse_all(value) {
                Some(keys) => bound.extend(keys.into_iter().map(|key| (key, entry.0, true))),
                None => wrong.push(format!("keys.{name}: unknown key")),
            }
        }
        for (action, _, keys, _) in ACTIONS {
            let changed = bound.iter().any(|(_, set, _)| *set == action);
            if !changed {
                let keys = parse_all(keys).unwrap_or_default();
                bound.extend(keys.into_iter().map(|key| (key, action, false)));
            }
        }
        (Self { bound }, wrong)
    }

    /// What `key` does here.
    pub fn action(&self, key: KeyEvent, scope: Scope) -> Option<Action> {
        let key = plain(key);
        let here = |set: bool| {
            let mut found = self.bound.iter();
            found.find(|(bound, action, custom)| {
                *custom == set && *bound == key && action.applies(scope)
            })
        };
        let found = here(true).or_else(|| here(false));
        found.map(|(_, action, _)| *action)
    }

    /// The keys that do `action` somewhere: another binding may have taken one.
    fn working(&self, action: Action) -> Vec<String> {
        let works = |key: KeyEvent| {
            let mut scopes = Scope::ALL.into_iter();
            scopes.any(|scope| self.action(key, scope) == Some(action))
        };
        let keys = self.bound.iter();
        keys.filter(|(key, bound, _)| *bound == action && works(*key))
            .map(|(key, _, _)| show(*key))
            .collect()
    }

    /// The first key of `action`, as the screen shows it; empty for none.
    pub fn label(&self, action: Action) -> String {
        self.working(action).into_iter().next().unwrap_or_default()
    }

    /// The key list: keys and what they do.
    pub fn help(&self) -> Vec<(String, &'static str)> {
        let rows = ACTIONS
            .iter()
            .filter(|entry| entry.0 != Action::Up && entry.0 != Action::Down)
            .map(|(action, _, _, what)| (self.working(*action).join(" "), *what));
        rows.filter(|(keys, _)| !keys.is_empty()).collect()
    }
}

/// Shift is part of the character.
fn plain(key: KeyEvent) -> KeyEvent {
    let modifiers = key.modifiers & (KeyModifiers::CONTROL | KeyModifiers::ALT);
    KeyEvent::new(key.code, modifiers)
}

fn parse_all(value: &str) -> Option<Vec<KeyEvent>> {
    // a blank on its own is the space bar
    if value.trim().is_empty() {
        return (!value.is_empty()).then(|| vec![key(KeyCode::Char(' '))]);
    }
    value.split_whitespace().map(parse).collect()
}

fn key(code: KeyCode) -> KeyEvent {
    KeyEvent::new(code, KeyModifiers::NONE)
}

fn parse(name: &str) -> Option<KeyEvent> {
    let mut chars = name.chars();
    if let (Some(c), None) = (chars.next(), chars.next()) {
        return (!c.is_control()).then(|| key(KeyCode::Char(c)));
    }
    if let Some(letter) = name.to_ascii_lowercase().strip_prefix("ctrl-") {
        let mut chars = letter.chars();
        return match (chars.next(), chars.next()) {
            // Backspace, Tab, Enter, and the key that always leaves
            (Some('h' | 'i' | 'j' | 'm' | 'c'), None) => None,
            (Some(c @ 'a'..='z'), None) => {
                Some(KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL))
            }
            _ => None,
        };
    }
    let code = match name.to_ascii_lowercase().as_str() {
        "space" => KeyCode::Char(' '),
        "tab" => KeyCode::Tab,
        "enter" => KeyCode::Enter,
        "left" => KeyCode::Left,
        "right" => KeyCode::Right,
        "up" => KeyCode::Up,
        "down" => KeyCode::Down,
        "backspace" => KeyCode::Backspace,
        "home" => KeyCode::Home,
        "end" => KeyCode::End,
        "pageup" => KeyCode::PageUp,
        "pagedown" => KeyCode::PageDown,
        _ => return None,
    };
    Some(key(code))
}

fn show(key: KeyEvent) -> String {
    match key.code {
        KeyCode::Char(' ') => "space".into(),
        KeyCode::Char(c) if key.modifiers.contains(KeyModifiers::CONTROL) => format!("ctrl-{c}"),
        KeyCode::Char(c) => c.to_string(),
        KeyCode::Tab => "tab".into(),
        KeyCode::Enter => "enter".into(),
        KeyCode::Left => "←".into(),
        KeyCode::Right => "→".into(),
        KeyCode::Up => "↑".into(),
        KeyCode::Down => "↓".into(),
        KeyCode::Backspace => "backspace".into(),
        KeyCode::Home => "home".into(),
        KeyCode::End => "end".into(),
        KeyCode::PageUp => "pageup".into(),
        KeyCode::PageDown => "pagedown".into(),
        _ => String::new(),
    }
}
