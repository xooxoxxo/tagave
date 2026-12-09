//! Starts the daemon at login: a launchd agent on macOS, a systemd user unit
//! on Linux.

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
    /// `config`: `$XDG_CONFIG_HOME`, where systemd looks for user units;
    /// `None` for `~/.config`.
    Systemd {
        config: Option<PathBuf>,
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
            let config = env::var_os("XDG_CONFIG_HOME").map(PathBuf::from);
            // systemd ignores a relative one
            let config = config.filter(|config| config.is_absolute());
            Self::Systemd { config }
        }
    }

    fn file(&self, home: &Path) -> PathBuf {
        match self {
            Self::Launchd { .. } => home.join(format!("Library/LaunchAgents/{LABEL}.plist")),
            Self::Systemd { config } => {
                let config = config.clone().unwrap_or_else(|| home.join(".config"));
                config.join("systemd/user").join(UNIT)
            }
        }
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
        Manager::Systemd { .. } => run(&["systemctl", "--user", "daemon-reload"])
            .and_then(|()| run(&["systemctl", "--user", "enable", "--now", UNIT])),
    }
}

/// Stops it too. Does nothing when it is not installed. When it does not
/// stop, its file is kept, so that removing it can be tried again.
pub fn remove(manager: &Manager, home: &Path, run: &mut Run) -> Result<(), String> {
    let file = manager.file(home);
    if !file.exists() {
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
    fs::remove_file(&file).map_err(|err| format!("{}: {err}", file.display()))?;
    match manager {
        Manager::Launchd { .. } => Ok(()),
        Manager::Systemd { .. } => run(&["systemctl", "--user", "daemon-reload"]),
    }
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
