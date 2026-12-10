//! The real `tagave` program, kept away from the person's own files, keychain,
//! services and sound: a home folder of its own, `TAGAVE_TEST`, and no `PATH`.

use std::fs::File;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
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
    let state = if cfg!(target_os = "macos") {
        "Library/Application Support"
    } else {
        ".local/state"
    };
    let config = home.join(".config/tagave");
    Paths {
        socket: match cfg!(target_os = "macos") {
            true => home.join(state).join("tagave/daemon.sock"),
            false => home
                .join(state)
                .join("tagave")
                .join(tagave_daemon::host())
                .join("daemon.sock"),
        },
        config: config.join("config.toml"),
        cache: home.join("cache"),
        creds: config.join("credentials"),
        servers: home.join(state).join("tagave/servers"),
        volume: home.join(state).join("tagave/volume"),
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
            sign_in(home.path(), &[server]);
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

/// Puts the fake server's token where the program looks for it, for these
/// servers and no others.
pub fn sign_in(home: &Path, servers: &[&str]) {
    let creds = servers.iter().map(|server| {
        let token = serde_json::json!({ "token": crate::fake::TOKEN });
        (server.trim_end_matches('/').to_owned(), token)
    });
    let creds = serde_json::Value::Object(creds.collect());
    std::fs::write(paths(home).creds, creds.to_string()).unwrap();
}

/// Something that answers like a daemon, until it was told to quit so often.
pub fn stub(home: &Home, quits: usize) -> Arc<AtomicUsize> {
    let socket = home.socket();
    std::fs::create_dir_all(socket.parent().unwrap()).unwrap();
    let listener = UnixListener::bind(&socket).unwrap();
    let told = Arc::new(AtomicUsize::new(0));
    let count = told.clone();
    std::thread::spawn(move || {
        while count.load(Ordering::Acquire) < quits {
            let (stream, _) = listener.accept().unwrap();
            let mut to = stream.try_clone().unwrap();
            for line in BufReader::new(stream).lines() {
                let request: serde_json::Value = serde_json::from_str(&line.unwrap()).unwrap();
                let quit = request["cmd"] == "quit";
                if quit && count.fetch_add(1, Ordering::AcqRel) + 1 == quits {
                    std::fs::remove_file(&socket).unwrap();
                }
                let reply = serde_json::json!({ "id": request["id"], "ok": true });
                writeln!(to, "{reply}").unwrap();
                if quit {
                    break;
                }
            }
        }
    });
    told
}

/// Holds one of the daemon's locks for half a second; then true.
pub fn hold(home: &Home, extension: &str) -> Arc<AtomicBool> {
    let path = home.socket().with_extension(extension);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let file = File::create(path).unwrap();
    file.lock().unwrap();
    let free = Arc::new(AtomicBool::new(false));
    let set = free.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(500));
        set.store(true, Ordering::Release);
        drop(file);
    });
    free
}

/// The program on a pseudo-terminal.
pub struct Screen {
    pub child: Child,
    keys: File,
    /// Kept open, so the settings the program left can be read.
    line: OwnedFd,
    go: Sender<()>,
    shown: Receiver<Vec<u8>>,
    bytes: Vec<u8>,
}

/// A test that failed leaves no program behind.
impl Drop for Screen {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Screen {
    pub fn new(command: Command) -> Self {
        Self::until(command, None)
    }

    /// Nothing more is read once `mark` was: what the program writes then
    /// stays in the terminal. [`Screen::rest`] reads on.
    pub fn until(mut command: Command, mark: Option<&'static str>) -> Self {
        let (mut master, mut slave) = (0, 0);
        let none = std::ptr::null_mut::<libc::c_void>();
        let mut size = libc::winsize {
            ws_row: 40,
            ws_col: 80,
            ws_xpixel: 800,
            ws_ypixel: 800,
        };
        // A raw pointer: openpty takes `*mut winsize` on macOS and `*const winsize` on Linux.
        let size: *mut libc::winsize = &mut size;
        // SAFETY: two ints to write to and a size; no name or settings
        let opened =
            unsafe { libc::openpty(&mut master, &mut slave, none.cast(), none.cast(), size) };
        assert_eq!(opened, 0);
        // SAFETY: just opened, and nothing else has them
        let (keys, slave) = unsafe { (File::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) };
        let line = slave.try_clone().unwrap();
        let child = command
            .stdin(slave.try_clone().unwrap())
            .stdout(slave.try_clone().unwrap())
            .stderr(slave)
            .spawn()
            .unwrap();
        let (to, shown) = channel();
        let mut screen = keys.try_clone().unwrap();
        let (go, gate) = channel();
        std::thread::spawn(move || {
            let mut buf = [0; 1024];
            let mut mark = mark;
            let mut seen = Vec::new();
            loop {
                if let Some(text) = mark
                    && String::from_utf8_lossy(&seen).contains(text)
                {
                    mark = None;
                    let _ = gate.recv();
                }
                let Ok(n @ 1..) = screen.read(&mut buf) else {
                    return;
                };
                if mark.is_some() {
                    seen.extend_from_slice(&buf[..n]);
                }
                let _ = to.send(buf[..n].to_vec());
            }
        });
        Self {
            child,
            keys,
            line,
            go,
            shown,
            bytes: Vec::new(),
        }
    }

    /// Reads until the screen has shown `wanted`; returns all it showed.
    pub fn shows(&mut self, wanted: &str) -> String {
        // a screen that plays shows something every second
        let until = Instant::now() + PATIENCE;
        self.bytes.extend(self.shown.try_iter().flatten());
        loop {
            let text = String::from_utf8_lossy(&self.bytes).into_owned();
            if text.contains(wanted) {
                return text;
            }
            let left = until.saturating_duration_since(Instant::now());
            let Ok(more) = self.shown.recv_timeout(left) else {
                let _ = self.child.kill();
                panic!("no {wanted:?} in {text:?}");
            };
            self.bytes.extend(more);
        }
    }

    /// The terminal edits and echoes lines, as a shell expects it.
    pub fn cooked(&self) -> bool {
        // SAFETY: zeroes are valid settings, and the file is open
        let (read, mode) = unsafe {
            let mut mode: libc::termios = std::mem::zeroed();
            (libc::tcgetattr(self.line.as_raw_fd(), &mut mode), mode)
        };
        assert_eq!(read, 0);
        let both = libc::ICANON | libc::ECHO;
        mode.c_lflag & both == both
    }

    /// Reads on after the mark, until it shows `end`.
    pub fn rest(&mut self, end: &str) -> String {
        let _ = self.go.send(());
        self.shows(end)
    }

    /// What was typed and not read by the program: a line of it.
    pub fn typed(&self) -> String {
        let mut line = [0; 64];
        // SAFETY: the buffer is ours, with its length
        let read = unsafe {
            let fd = self.line.as_raw_fd();
            libc::fcntl(fd, libc::F_SETFL, libc::O_NONBLOCK);
            libc::read(fd, line.as_mut_ptr().cast(), line.len())
        };
        String::from_utf8_lossy(&line[..read.max(0) as usize]).into_owned()
    }

    /// Waits until `wanted` is on the screen now; returns the screen.
    pub fn displays(&mut self, wanted: &str) -> String {
        let until = Instant::now() + PATIENCE;
        loop {
            let text = picture(&self.bytes);
            if text.contains(wanted) {
                return text;
            }
            let left = until.saturating_duration_since(Instant::now());
            let Ok(more) = self.shown.recv_timeout(left) else {
                let _ = self.child.kill();
                panic!("no {wanted:?} on\n{text}");
            };
            self.bytes.extend(more);
        }
    }

    pub fn press(&mut self, keys: &str) {
        self.keys.write_all(keys.as_bytes()).unwrap();
    }
}

/// What 80 × 40 cells show after these bytes: text, moves of the cursor and
/// clearing. Colours and the rest are left out; every character is one wide.
fn picture(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let mut cells = vec![[' '; 80]; 40];
    let (mut row, mut col) = (0, 0);
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        if c != '\x1b' {
            if !c.is_control() && row < 40 && col < 80 {
                cells[row][col] = c;
                col += 1;
            }
            continue;
        }
        match chars.next() {
            Some('[') => {
                let mut args = String::new();
                let last = chars.by_ref().find(|c| {
                    args.push(*c);
                    ('@'..='~').contains(c)
                });
                args.pop();
                match last {
                    Some('H') => {
                        let mut at = args.split(';').map(|n| n.parse().unwrap_or(1) - 1);
                        (row, col) = (at.next().unwrap_or(0), at.next().unwrap_or(0));
                    }
                    Some('J') => cells = vec![[' '; 80]; 40],
                    _ => {}
                }
            }
            // a question for the terminal, up to its ST
            Some(']' | '_') => {
                let _ = chars.by_ref().find(|c| *c == '\\');
            }
            _ => {}
        }
    }
    let lines: Vec<String> = cells.iter().map(|row| row.iter().collect()).collect();
    lines.join("\n")
}
