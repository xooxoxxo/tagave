//! Starts the daemon at login: a launchd agent on macOS, a systemd user unit
//! on Linux.

use std::ffi::OsString;
use std::os::unix::ffi::OsStringExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;
use std::{env, fs, io};

/// The launchd label.
const LABEL: &str = "dev.tagave.daemon";
const UNIT: &str = "tagave.service";
/// launchd can still be stopping the old agent when the new one is loaded.
const TRIES: u32 = 10;

pub enum Manager {
    Launchd {
        uid: u32,
    },
    /// `config`: the user manager's `$XDG_CONFIG_HOME`, where it looks for
    /// user units; `None` for `~/.config`. `shell`: this shell's, where an
    /// earlier install may have put one, removed too.
    Systemd {
        config: Option<PathBuf>,
        shell: Option<PathBuf>,
    },
}

/// Runs a command; the error is what it said.
pub type Run<'a> = dyn FnMut(&[&str]) -> Result<(), String> + 'a;

impl Manager {
    /// This machine's.
    pub fn system() -> Self {
        if cfg!(target_os = "macos") {
            // SAFETY: no arguments, cannot fail
            let uid = unsafe { libc::getuid() };
            Self::Launchd { uid }
        } else {
            // the manager's environment, not this shell's: a variable set in
            // a shell's startup file does not reach it
            let shown = Command::new("systemctl")
                .args(["--user", "show-environment"])
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output();
            let shown = shown.ok().filter(|shown| shown.status.success());
            let config =
                shown.and_then(|shown| manager_config(&String::from_utf8_lossy(&shown.stdout)));
            let shell = env::var_os("XDG_CONFIG_HOME").map(PathBuf::from);
            let shell = shell.filter(|shell| shell.is_absolute());
            Self::Systemd { config, shell }
        }
    }

    fn file(&self, home: &Path) -> PathBuf {
        match self {
            Self::Launchd { .. } => home.join(format!("Library/LaunchAgents/{LABEL}.plist")),
            Self::Systemd { config, .. } => {
                let config = config.clone().unwrap_or_else(|| home.join(".config"));
                config.join("systemd/user").join(UNIT)
            }
        }
    }

    /// Where an install may be: its place now, then where others put it.
    fn files(&self, home: &Path) -> Vec<PathBuf> {
        let mut files = vec![self.file(home)];
        if let Self::Systemd { shell, .. } = self {
            let others = [Some(home.join(".config")), shell.clone()];
            for config in others.into_iter().flatten() {
                let file = config.join("systemd/user").join(UNIT);
                if !files.contains(&file) {
                    files.push(file);
                }
            }
        }
        files
    }

    pub fn text(&self, exe: &Path) -> String {
        match self {
            Self::Launchd { .. } => plist(exe),
            Self::Systemd { .. } => unit(exe),
        }
    }
}

/// launchd started this process, and would start it again after a failure. A
/// second daemon must not look like one.
pub fn by_launchd() -> bool {
    env::var_os("XPC_SERVICE_NAME").is_some_and(|name| name == LABEL)
}

pub fn install(manager: &Manager, home: &Path, exe: &Path, run: &mut Run) -> Result<(), String> {
    let file = manager.file(home);
    let failed = |err: io::Error| format!("{}: {err}", file.display());
    let before = match fs::read(&file) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => None,
        text => Some(text.map_err(failed)?),
    };
    fs::create_dir_all(file.parent().unwrap_or(home)).map_err(failed)?;
    let put = |text: &[u8], run: &mut Run| {
        fs::write(&file, text).map_err(failed)?;
        load(manager, &file, before.is_some(), run)
    };
    put(manager.text(exe).as_bytes(), run).inspect_err(|_| {
        // as it was
        let _ = match &before {
            Some(before) => put(before, run),
            None => remove(manager, home, run),
        };
    })
}

fn load(manager: &Manager, file: &Path, again: bool, run: &mut Run) -> Result<(), String> {
    match manager {
        Manager::Launchd { uid } => {
            if again {
                // fails when it was not loaded
                let _ = run(&["launchctl", "bootout", &format!("gui/{uid}/{LABEL}")]);
            }
            let (domain, path) = (format!("gui/{uid}"), file.to_string_lossy());
            let mut tries = if again { TRIES } else { 1 };
            loop {
                let loaded = run(&["launchctl", "bootstrap", &domain, &path]);
                tries -= 1;
                if loaded.is_ok() || tries == 0 {
                    break loaded;
                }
                std::thread::sleep(Duration::from_millis(300));
            }
        }
        Manager::Systemd { .. } => {
            run(&["systemctl", "--user", "daemon-reload"])?;
            if !again {
                return run(&["systemctl", "--user", "enable", "--now", UNIT]);
            }
            // `--now` starts a stopped unit, but leaves a running one on the
            // old program
            run(&["systemctl", "--user", "enable", UNIT])?;
            run(&["systemctl", "--user", "restart", UNIT])
        }
    }
}

/// Stops it too. Does nothing when it is not installed. When it does not
/// stop, its file is kept, so that removing it can be tried again.
pub fn remove(manager: &Manager, home: &Path, run: &mut Run) -> Result<(), String> {
    let files: Vec<_> = manager
        .files(home)
        .into_iter()
        .filter(|file| file.exists())
        .collect();
    if files.is_empty() {
        return Ok(());
    }
    let stopped = match manager {
        Manager::Launchd { uid } => run(&["launchctl", "bootout", &format!("gui/{uid}/{LABEL}")]),
        Manager::Systemd { .. } => run(&["systemctl", "--user", "disable", "--now", UNIT]),
    };
    if let Err(err) = stopped {
        // it also fails when it was not loaded: fine, unless it still is
        let loaded = match manager {
            Manager::Launchd { uid } => run(&["launchctl", "print", &format!("gui/{uid}/{LABEL}")]),
            Manager::Systemd { .. } => run(&["systemctl", "--user", "is-active", "--quiet", UNIT]),
        };
        if loaded.is_ok() {
            return Err(err);
        }
    }
    for file in &files {
        fs::remove_file(file).map_err(|err| format!("{}: {err}", file.display()))?;
    }
    match manager {
        Manager::Launchd { .. } => Ok(()),
        Manager::Systemd { .. } => run(&["systemctl", "--user", "daemon-reload"]),
    }
}

/// `XDG_CONFIG_HOME` in `systemctl --user show-environment`; `None` when it
/// is not set there, or not absolute (systemd ignores that).
pub fn manager_config(shown: &str) -> Option<PathBuf> {
    let value = shown
        .lines()
        .find_map(|line| line.strip_prefix("XDG_CONFIG_HOME="))?;
    let config = PathBuf::from(OsString::from_vec(unquote(value)?));
    config.is_absolute().then_some(config)
}

/// A value as systemd quotes it for a shell: bare, `"…"` with `\` before
/// `"`, `\`, `` ` `` and `$`, or `$'…'` with C escapes. Decoded, never run;
/// `None` for anything else.
fn unquote(value: &str) -> Option<Vec<u8>> {
    if let Some(inner) = value.strip_prefix("$'") {
        let inner = inner.strip_suffix('\'')?;
        let mut out = Vec::new();
        let mut bytes = inner.bytes();
        while let Some(byte) = bytes.next() {
            if byte == b'\'' {
                return None;
            }
            if byte != b'\\' {
                out.push(byte);
                continue;
            }
            let escaped = match bytes.next()? {
                b'\\' => b'\\',
                b'\'' => b'\'',
                b'"' => b'"',
                b'n' => b'\n',
                b't' => b'\t',
                b'r' => b'\r',
                b'a' => 0x07,
                b'b' => 0x08,
                b'f' => 0x0c,
                b'v' => 0x0b,
                b'x' => {
                    let hex = [bytes.next()?, bytes.next()?];
                    u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?
                }
                _ => return None,
            };
            out.push(escaped);
        }
        return Some(out);
    }
    if let Some(inner) = value.strip_prefix('"') {
        let inner = inner.strip_suffix('"')?;
        let mut out = Vec::new();
        let mut bytes = inner.bytes();
        while let Some(byte) = bytes.next() {
            match byte {
                b'\\' => match bytes.next()? {
                    escaped @ (b'"' | b'\\' | b'`' | b'$') => out.push(escaped),
                    _ => return None,
                },
                b'"' => return None,
                byte => out.push(byte),
            }
        }
        return Some(out);
    }
    // a bare value has nothing a shell would read differently
    let plain = !value.bytes().any(|b| b"'\"\\$` \t".contains(&b));
    plain.then(|| value.as_bytes().to_vec())
}

/// Runs it on this machine.
pub fn run(words: &[&str]) -> Result<(), String> {
    let failed = |why: &str| Err(format!("{}: {why}", words[0]));
    let done = Command::new(words[0])
        .args(&words[1..])
        .stdin(Stdio::null())
        .output();
    match done {
        Err(err) => failed(&err.to_string()),
        Ok(done) if done.status.success() => Ok(()),
        Ok(done) => match String::from_utf8_lossy(&done.stderr).trim() {
            "" => failed("failed"),
            said => failed(said),
        },
    }
}

/// This program, by its name in `PATH` when that leads here: a package
/// manager's real path changes with each version.
pub fn exe() -> io::Result<PathBuf> {
    let exe = env::current_exe()?;
    let real = fs::canonicalize(&exe)?;
    let path = env::var_os("PATH").unwrap_or_default();
    let mut names = env::split_paths(&path)
        .filter(|folder| folder.is_absolute())
        .map(|folder| folder.join("tagave"));
    let found = names.find(|name| fs::canonicalize(name).is_ok_and(|path| path == real));
    Ok(found.unwrap_or(exe))
}

pub fn plist(exe: &Path) -> String {
    let exe = exe.to_string_lossy();
    let exe = exe.replace('&', "&amp;").replace('<', "&lt;");
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>{LABEL}</string>
	<key>ProgramArguments</key>
	<array>
		<string>{exe}</string>
		<string>daemon</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>ProcessType</key>
	<string>Interactive</string>
</dict>
</plist>
"#
    )
}

/// Exit code 3: a daemon runs already.
pub fn unit(exe: &Path) -> String {
    let exe = exe.to_string_lossy();
    let exe = exe.replace('\\', "\\\\").replace('"', "\\\"");
    // a `$` stays: systemd replaces it in arguments, not in the program's path
    let exe = exe.replace('%', "%%");
    format!(
        r#"[Unit]
Description=tagave player

[Service]
ExecStart="{exe}" daemon
Restart=on-failure
RestartPreventExitStatus=3
SuccessExitStatus=3

[Install]
WantedBy=default.target
"#
    )
}
