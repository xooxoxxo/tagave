//! `config.toml`. The daemon changes only the keys it is told to: comments,
//! order and keys it does not know stay as they are.

use std::collections::BTreeMap;
use std::ffi::CStr;
use std::fmt;
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::Path;
use std::str::FromStr;

use tagave_api::{DEVICE_NAME_MAX, Url};
use toml_edit::{DocumentMut, Item, Table, Value};

use crate::random;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Normalize {
    #[default]
    Track,
    Album,
    Off,
}

/// The now-playing screen's layout.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Layout {
    #[default]
    Column,
    Panes,
}

/// `[keys]`: an action to its key. The now-playing screen reads them.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Keys(pub BTreeMap<String, String>);

/// `[theme]`: colours. `None` is the screen's own.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Theme {
    pub accent: Option<String>,
    pub dim: Option<String>,
    pub bg: Option<String>,
}

/// Bytes, written `2GB`, `500MB`, `1.5GiB` or a plain number.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct ByteSize(pub u64);

const UNITS: [(&str, u64); 9] = [
    ("TIB", 1 << 40),
    ("GIB", 1 << 30),
    ("MIB", 1 << 20),
    ("KIB", 1 << 10),
    ("TB", 1_000_000_000_000),
    ("GB", 1_000_000_000),
    ("MB", 1_000_000),
    ("KB", 1_000),
    ("B", 1),
];

impl FromStr for ByteSize {
    type Err = ();

    fn from_str(s: &str) -> Result<Self, ()> {
        let s = s.trim().to_ascii_uppercase();
        let (number, unit) = UNITS
            .iter()
            .find_map(|(name, unit)| Some((s.strip_suffix(name)?, *unit)))
            .unwrap_or((&s, 1));
        let number: f64 = number.trim().parse().map_err(|_| ())?;
        let bytes = number * unit as f64;
        if bytes.is_finite() && (0.0..1e18).contains(&bytes) {
            Ok(Self(bytes as u64))
        } else {
            Err(())
        }
    }
}

impl fmt::Display for ByteSize {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let decimal = &UNITS[4..8];
        match decimal
            .iter()
            .find(|(_, unit)| self.0 >= *unit && self.0.is_multiple_of(*unit))
        {
            Some((name, unit)) => write!(f, "{}{name}", self.0 / unit),
            None => write!(f, "{}", self.0),
        }
    }
}

/// The settings, with their key in the file where it differs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    /// What this device is called. `tagave on <hostname>` unless set.
    pub name: String,
    /// An audio output's name; `None` is the system's default.
    pub output: Option<String>,
    /// `crossfade`: seconds, 0 to 12.
    pub crossfade_s: u8,
    pub normalize: Normalize,
    /// A library id; `None` is the first music library.
    pub library: Option<String>,
    pub layout: Layout,
    pub keys: Keys,
    pub theme: Theme,
    pub cache_max: ByteSize,
    /// `idle_release`: seconds paused before the audio output is closed.
    pub idle_release_s: u32,
    pub server: Option<Url>,
    /// Random, made once, so the terminal keeps its identity.
    pub device_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConfigError {
    UnknownKey(String),
    /// The key, and what it takes.
    Value(String, &'static str),
    /// The file cannot be read or written, or is not valid TOML.
    File(String),
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnknownKey(key) => write!(f, "{key}: unknown key"),
            Self::Value(key, takes) => write!(f, "{key}: {takes}"),
            Self::File(detail) => write!(f, "config.toml: {detail}"),
        }
    }
}

impl std::error::Error for ConfigError {}

fn file_error(err: io::Error) -> ConfigError {
    ConfigError::File(err.to_string())
}

impl Default for Config {
    /// No `device_id` yet: [`Config::load`] makes it.
    fn default() -> Self {
        Self {
            name: default_name(),
            output: None,
            crossfade_s: 0,
            normalize: Normalize::default(),
            library: None,
            layout: Layout::default(),
            keys: Keys::default(),
            theme: Theme::default(),
            cache_max: ByteSize(2_000_000_000),
            idle_release_s: 60,
            server: None,
            device_id: String::new(),
        }
    }
}

const PLAIN_KEYS: [&str; 13] = [
    "name",
    "output",
    "crossfade",
    "normalize",
    "library",
    "layout",
    "theme.accent",
    "theme.dim",
    "theme.bg",
    "cache_max",
    "idle_release",
    "server",
    "device_id",
];

impl Config {
    /// Reads the file. A device id that is missing is made and saved.
    pub fn load(path: &Path) -> Result<Self, ConfigError> {
        let mut config = Self::parse(&read(path)?)?;
        if config.device_id.is_empty() {
            config.device_id = random::uuid();
            config.save(path)?;
        }
        Ok(config)
    }

    /// The server in a file whose other settings may be wrong.
    pub fn load_server(path: &Path) -> Option<Url> {
        let doc = read(path).ok()?;
        server(&scalar("server", doc.get("server")?).ok()?)
    }

    /// Writes the keys that differ from the file's.
    pub fn save(&self, path: &Path) -> Result<(), ConfigError> {
        let mut doc = read(path)?;
        let before = Self::parse(&doc)?;
        let names = self.keys.0.keys().chain(before.keys.0.keys());
        let names = names.map(|name| format!("keys.{name}"));
        let keys: Vec<String> = PLAIN_KEYS
            .map(String::from)
            .into_iter()
            .chain(names)
            .collect();
        let mut changed = false;
        for key in keys {
            let value = self.get(&key)?;
            if value != before.get(&key)? {
                write_key(&mut doc, &key, value)?;
                changed = true;
            }
        }
        if changed {
            replace(path, &doc.to_string())
        } else {
            Ok(())
        }
    }

    /// A setting as text; `None` when it is not set.
    pub fn get(&self, key: &str) -> Result<Option<String>, ConfigError> {
        let text = |value: &dyn fmt::Display| Some(value.to_string());
        Ok(match key {
            "name" => text(&self.name),
            "output" => self.output.clone(),
            "crossfade" => text(&self.crossfade_s),
            "normalize" => text(&match self.normalize {
                Normalize::Track => "track",
                Normalize::Album => "album",
                Normalize::Off => "off",
            }),
            "library" => self.library.clone(),
            "layout" => text(&match self.layout {
                Layout::Column => "column",
                Layout::Panes => "panes",
            }),
            "theme.accent" => self.theme.accent.clone(),
            "theme.dim" => self.theme.dim.clone(),
            "theme.bg" => self.theme.bg.clone(),
            "cache_max" => text(&self.cache_max),
            "idle_release" => text(&self.idle_release_s),
            "server" => self.server.as_ref().map(Url::to_string),
            "device_id" => Some(self.device_id.clone()).filter(|id| !id.is_empty()),
            _ => match key.strip_prefix("keys.") {
                Some(name) if !name.is_empty() => self.keys.0.get(name).cloned(),
                _ => return Err(ConfigError::UnknownKey(key.into())),
            },
        })
    }

    /// Changes a setting. An empty value takes it back to its default.
    /// `device_id` cannot be set.
    pub fn set(&mut self, key: &str, value: &str) -> Result<(), ConfigError> {
        if key == "device_id" {
            return Err(ConfigError::Value(key.into(), "cannot be changed"));
        }
        self.assign(key, value)
    }

    fn assign(&mut self, key: &str, value: &str) -> Result<(), ConfigError> {
        // the server trims U+FEFF too
        let value = value.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
        let bad = |takes| ConfigError::Value(key.into(), takes);
        let some = || Some(value.to_owned()).filter(|value| !value.is_empty());
        if value.is_empty() {
            let default = Self::default();
            match key {
                "name" => self.name = default.name,
                "crossfade" => self.crossfade_s = default.crossfade_s,
                "normalize" => self.normalize = default.normalize,
                "layout" => self.layout = default.layout,
                "cache_max" => self.cache_max = default.cache_max,
                "idle_release" => self.idle_release_s = default.idle_release_s,
                "server" => self.server = None,
                _ => {}
            }
        }
        match key {
            "output" => self.output = some(),
            "library" => self.library = some(),
            "theme.accent" => self.theme.accent = some(),
            "theme.dim" => self.theme.dim = some(),
            "theme.bg" => self.theme.bg = some(),
            "name" | "crossfade" | "normalize" | "layout" | "cache_max" | "idle_release"
            | "server"
                if value.is_empty() => {}
            "name" => {
                if value.encode_utf16().count() > DEVICE_NAME_MAX
                    || value.chars().any(char::is_control)
                {
                    return Err(bad("at most 60 characters"));
                }
                self.name = value.into();
            }
            "crossfade" => {
                let seconds = value.parse().ok().filter(|seconds| *seconds <= 12);
                self.crossfade_s = seconds.ok_or_else(|| bad("0 to 12 seconds"))?;
            }
            "normalize" => {
                self.normalize = match value {
                    "track" => Normalize::Track,
                    "album" => Normalize::Album,
                    "off" => Normalize::Off,
                    _ => return Err(bad("track, album or off")),
                }
            }
            "layout" => {
                self.layout = match value {
                    "column" => Layout::Column,
                    "panes" => Layout::Panes,
                    _ => return Err(bad("column or panes")),
                }
            }
            "cache_max" => {
                self.cache_max = value.parse().map_err(|()| bad("a size such as 2GB"))?
            }
            "idle_release" => {
                self.idle_release_s = value.parse().map_err(|_| bad("a number of seconds"))?
            }
            "server" => {
                self.server =
                    Some(server(value).ok_or_else(|| {
                        bad("an http or https address without a user or password")
                    })?)
            }
            "device_id" => {
                let valid = |b: u8| b.is_ascii_alphanumeric() || b == b'-';
                if !(8..=64).contains(&value.len()) || !value.bytes().all(valid) {
                    return Err(bad("8 to 64 letters, digits or dashes"));
                }
                self.device_id = value.into();
            }
            _ => match key.strip_prefix("keys.") {
                Some(name) if !name.is_empty() => {
                    match some() {
                        Some(value) => self.keys.0.insert(name.into(), value),
                        None => self.keys.0.remove(name),
                    };
                }
                _ => return Err(ConfigError::UnknownKey(key.into())),
            },
        }
        Ok(())
    }

    fn parse(doc: &DocumentMut) -> Result<Self, ConfigError> {
        let mut config = Self::default();
        for key in PLAIN_KEYS {
            let item = match key.split_once('.') {
                Some((table, name)) => doc.get(table).and_then(|table| table.get(name)),
                None => doc.get(key),
            };
            if let Some(item) = item {
                config.assign(key, &scalar(key, item)?)?;
            }
        }
        if let Some(keys) = doc.get("keys").and_then(Item::as_table_like) {
            for (name, item) in keys.iter() {
                let key = format!("keys.{name}");
                config.assign(&key, &scalar(&key, item)?)?;
            }
        }
        Ok(config)
    }
}

/// The address a server is kept under: its origin.
fn server(value: &str) -> Option<Url> {
    let mut url: Url = value.parse().ok()?;
    let plain = url.username().is_empty() && url.password().is_none();
    if !matches!(url.scheme(), "http" | "https") || !url.has_host() || !plain {
        return None;
    }
    url.set_path("/");
    url.set_query(None);
    url.set_fragment(None);
    Some(url)
}

fn scalar(key: &str, item: &Item) -> Result<String, ConfigError> {
    match item.as_value() {
        Some(Value::String(text)) => Ok(text.value().clone()),
        Some(Value::Integer(number)) => Ok(number.value().to_string()),
        _ => Err(ConfigError::Value(key.into(), "a text or a whole number")),
    }
}

fn write_key(doc: &mut DocumentMut, key: &str, value: Option<String>) -> Result<(), ConfigError> {
    let (table, name) = match key.split_once('.') {
        Some((table, name)) => {
            let item = doc.entry(table).or_insert(Item::Table(Table::new()));
            let table = item.as_table_like_mut();
            (
                table.ok_or_else(|| ConfigError::Value(key.into(), "not in a table"))?,
                name,
            )
        }
        None => (doc.as_table_mut() as &mut dyn toml_edit::TableLike, key),
    };
    let Some(value) = value else {
        table.remove(name);
        return Ok(());
    };
    let number = matches!(key, "crossfade" | "idle_release");
    let mut value: Value = match value.parse::<i64>() {
        Ok(value) if number => value.into(),
        _ => value.into(),
    };
    match table.get_mut(name) {
        // in place: the comments around it stay
        Some(item) => {
            if let Some(old) = item.as_value() {
                *value.decor_mut() = old.decor().clone();
            }
            *item = Item::Value(value);
        }
        None => {
            table.insert(name, Item::Value(value));
        }
    }
    Ok(())
}

fn read(path: &Path) -> Result<DocumentMut, ConfigError> {
    match fs::read_to_string(path) {
        // the parser's message would quote the line
        Ok(text) => text.parse().map_err(|err: toml_edit::TomlError| {
            let start = err.span().map_or(0, |span| span.start).min(text.len());
            let line = text.as_bytes()[..start]
                .iter()
                .filter(|b| **b == b'\n')
                .count()
                + 1;
            ConfigError::File(format!("not valid TOML at line {line}"))
        }),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(DocumentMut::new()),
        Err(err) => Err(file_error(err)),
    }
}

/// Writes a new file and moves it into place. A symlink (a dotfiles folder)
/// stays one: its target is replaced.
pub(crate) fn replace(path: &Path, text: &str) -> Result<(), ConfigError> {
    let folder = path.parent().unwrap_or(Path::new("/"));
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(folder)
        .map_err(file_error)?;
    let path = fs::canonicalize(path).unwrap_or_else(|_| path.to_owned());
    let new = path.with_extension(format!("toml.{}", random::uuid()));
    let written = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&new)
        .and_then(|mut file| file.write_all(text.as_bytes()))
        .and_then(|()| fs::rename(&new, &path));
    written.map_err(|err| {
        let _ = fs::remove_file(&new);
        file_error(err)
    })
}

fn default_name() -> String {
    let mut buf = [0u8; 256];
    // SAFETY: the buffer is ours and its length is passed.
    let failed = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } != 0;
    let host = CStr::from_bytes_until_nul(&buf).ok().filter(|_| !failed);
    let host = host.map(CStr::to_string_lossy).unwrap_or_default();
    let host = host.split('.').next().unwrap_or_default();
    if host.is_empty() {
        return "tagave".into();
    }
    let name = format!("tagave on {host}");
    name.chars().take(DEVICE_NAME_MAX / 2).collect()
}

#[cfg(test)]
mod tests;
