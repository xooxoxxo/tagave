//! The real `tagave` program, kept away from the person's own files, keychain,
//! services and sound: a home folder of its own, `TAGAVE_TEST`, and no `PATH`.

use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::{FromRawFd, OwnedFd};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc::{Receiver, channel};
use std::time::{Duration, Instant};

use tagave_daemon::Paths;
use tempfile::TempDir;

/// Only a hang takes this long.
const PATIENCE: Duration = Duration::from_secs(60);

/// Short, because a socket's path is at most 103 bytes on macOS.
pub fn home() -> TempDir {
    let mut home = tempfile::Builder::new();
    home.prefix("tagave").tempdir_in("/tmp").unwrap()
}

/// Where the program keeps its files for this home folder.
pub fn paths(home: &Path) -> Paths {
    let run = if cfg!(target_os = "macos") {
        "Library/Application Support"
    } else {
        "run"
    };
    let config = home.join(".config/tagave");
    Paths {
        socket: home.join(run).join("tagave/daemon.sock"),
        config: config.join("config.toml"),
        cache: home.join("cache"),
        creds: config.join("credentials"),
    }
}

pub fn command(home: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_tagave"));
    command
        .args(args)
        .env_clear()
        .env("HOME", home)
        .env("XDG_RUNTIME_DIR", home.join("run"))
        .env("XDG_CACHE_HOME", home.join("cache"))
        .env("TAGAVE_TEST", "1")
        .env("PATH", "/nonexistent")
        .env("TERM", "xterm")
        .stdin(Stdio::null());
    command
}

#[derive(Debug)]
pub struct Out {
    pub code: i32,
    pub out: String,
    pub err: String,
}

impl Out {
    /// It worked, and said nothing but this.
    #[track_caller]
    pub fn says(&self, wanted: &str) {
        let got = (self.code, &*self.out, &*self.err);
        assert_eq!(got, (0, wanted, ""));
    }

    #[track_caller]
    pub fn fails(&self, code: i32, wanted: &str) {
        let got = (self.code, &*self.out, &*self.err);
        assert_eq!(got, (code, "", wanted));
    }
}

pub fn ends(child: &mut Child) -> ExitStatus {
    let start = Instant::now();
    while start.elapsed() < PATIENCE {
        if let Some(status) = child.try_wait().unwrap() {
            return status;
        }
        std::thread::sleep(Duration::from_millis(2));
    }
    let _ = child.kill();
    let _ = child.wait();
    panic!("it does not end");
}

/// Runs to the end, outside the runtime's threads. The output must fit a pipe.
pub async fn finish(mut command: Command, stdin: &'static str) -> Out {
    let run = move || {
        if !stdin.is_empty() {
            command.stdin(Stdio::piped());
        }
        let command = command.stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = command.spawn().unwrap();
        if let Some(mut to) = child.stdin.take() {
            to.write_all(stdin.as_bytes()).unwrap();
        }
        let status = ends(&mut child);
        let (mut out, mut err) = (String::new(), String::new());
        let from = (child.stdout.as_mut(), child.stderr.as_mut());
        from.0.unwrap().read_to_string(&mut out).unwrap();
        from.1.unwrap().read_to_string(&mut err).unwrap();
        let code = status.code().expect("it ends by itself");
        Out { code, out, err }
    };
    tokio::task::spawn_blocking(run).await.unwrap()
}

/// A home folder whose daemon, when there is one, is a process of its own.
pub struct Home(pub TempDir);

impl Home {
    /// Signed in to `server`, or with no settings at all.
    pub fn new(server: Option<&str>) -> Self {
        let home = Self(home());
        if let Some(server) = server {
            let config =
                format!("server = \"{server}\"\nname = \"Desk\"\ndevice_id = \"desk-0001\"\n");
            std::fs::create_dir_all(home.paths().creds.parent().unwrap()).unwrap();
            std::fs::write(home.paths().config, config).unwrap();
            sign_in(home.path());
        }
        home
    }

    pub fn path(&self) -> &Path {
        self.0.path()
    }

    pub fn paths(&self) -> Paths {
        paths(self.path())
    }

    pub fn socket(&self) -> PathBuf {
        self.paths().socket
    }

    pub async fn run(&self, args: &[&str]) -> Out {
        finish(command(self.path(), args), "").await
    }

    pub fn daemon_lives(&self) -> bool {
        std::os::unix::net::UnixStream::connect(self.socket()).is_ok()
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        if self.daemon_lives() {
            let mut quit = command(self.path(), &["quit"]).spawn().unwrap();
            ends(&mut quit);
        }
    }
}

/// Puts the fake server's token where the program looks for it.
pub fn sign_in(home: &Path) {
    let creds = format!("{{\"token\":\"{}\"}}", crate::fake::TOKEN);
    std::fs::write(paths(home).creds, creds).unwrap();
}

/// The program on a pseudo-terminal.
pub struct Screen {
    pub child: Child,
    keys: File,
    shown: Receiver<Vec<u8>>,
    bytes: Vec<u8>,
}

impl Screen {
    pub fn new(mut command: Command) -> Self {
        let (mut master, mut slave) = (0, 0);
        let none = std::ptr::null_mut::<libc::c_void>();
        let mut size = libc::winsize {
            ws_row: 40,
            ws_col: 80,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        // SAFETY: two ints to write to and a size; no name or settings
        let opened =
            unsafe { libc::openpty(&mut master, &mut slave, none.cast(), none.cast(), &mut size) };
        assert_eq!(opened, 0);
        // SAFETY: just opened, and nothing else has them
        let (keys, slave) = unsafe { (File::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) };
        let child = command
            .stdin(slave.try_clone().unwrap())
            .stdout(slave.try_clone().unwrap())
            .stderr(slave)
            .spawn()
            .unwrap();
        let (to, shown) = channel();
        let mut screen = keys.try_clone().unwrap();
        std::thread::spawn(move || {
            let mut buf = [0; 1024];
            while let Ok(n @ 1..) = screen.read(&mut buf) {
                let _ = to.send(buf[..n].to_vec());
            }
        });
        Self {
            child,
            keys,
            shown,
            bytes: Vec::new(),
        }
    }

    /// Reads until the screen has shown `wanted`; returns all it showed.
    pub fn shows(&mut self, wanted: &str) -> String {
        loop {
            let text = String::from_utf8_lossy(&self.bytes).into_owned();
            if text.contains(wanted) {
                return text;
            }
            let Ok(more) = self.shown.recv_timeout(PATIENCE) else {
                let _ = self.child.kill();
                panic!("no {wanted:?} in {text:?}");
            };
            self.bytes.extend(more);
        }
    }

    pub fn press(&mut self, keys: &str) {
        self.keys.write_all(keys.as_bytes()).unwrap();
    }
}
