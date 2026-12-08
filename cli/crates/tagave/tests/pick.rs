//! The pick list: its text, its keys, and the terminal afterwards.

use std::io;

use crossterm::event::{Event, KeyCode, KeyEvent, KeyModifiers};
use tagave::pick::{PickError, list, pick, run};
use tagave_proto::{Choice, Kind};
use unicode_width::UnicodeWidthStr;

fn choice(n: u32, title: &str, sub: &str, year: Option<i32>) -> Choice {
    Choice {
        n,
        kind: Kind::Album,
        id: Some(format!("a{n}")),
        title: title.into(),
        sub: sub.into(),
        year,
    }
}

fn blue() -> Vec<Choice> {
    vec![
        choice(1, "Blue", "Joni Mitchell", Some(1971)),
        choice(2, "Blue Train", "John Coltrane", Some(1957)),
        choice(3, "Kind of Blue", "Miles Davis", Some(1959)),
        choice(4, "Blue Lines", "Massive Attack", Some(1991)),
    ]
}

fn key(code: KeyCode) -> Event {
    Event::Key(KeyEvent::new(code, KeyModifiers::NONE))
}

fn ctrl(c: char) -> Event {
    Event::Key(KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL))
}

/// What these keys pick, how many are left over, and what was written.
fn press(choices: &[Choice], size: (u16, u16), keys: Vec<Event>) -> (Option<u32>, usize, String) {
    let mut keys = keys.into_iter();
    let mut out = Vec::new();
    let next = || keys.next().ok_or(io::ErrorKind::UnexpectedEof.into());
    let picked = run(choices, size, next, &mut out).unwrap();
    (picked, keys.len(), String::from_utf8(out).unwrap())
}

#[test]
fn keys_pick() {
    use KeyCode::{Char, Down, Enter, Esc, Up};
    let others = vec![key(Char('0')), key(Char('5')), key(Char('x')), ctrl('2')];
    for (keys, wanted) in [
        // no Enter
        (vec![key(Char('3')), key(Enter)], (Some(3), 1)),
        (vec![key(Esc)], (None, 0)),
        (vec![ctrl('c')], (None, 0)),
        (vec![key(Enter)], (Some(1), 0)),
        (vec![key(Down), key(Down), key(Enter)], (Some(3), 0)),
        (vec![key(Down), key(Up), key(Up), key(Enter)], (Some(1), 0)),
        (
            [vec![key(Down); 9], vec![key(Enter)]].concat(),
            (Some(4), 0),
        ),
        // not on the list, or no digit
        ([others, vec![key(Char('4'))]].concat(), (Some(4), 0)),
    ] {
        let (picked, left, _) = press(&blue(), (80, 24), keys.clone());
        assert_eq!((picked, left), wanted, "{keys:?}");
    }
}

/// The layout in the design.
#[test]
fn the_list_is_as_designed() {
    let wanted = "  1  Blue                    Joni Mitchell     1971
  2  Blue Train              John Coltrane     1957
  3  Kind of Blue            Miles Davis       1959
  4  Blue Lines              Massive Attack    1991";
    assert_eq!(list(&blue(), Some(80)).join("\n"), wanted);
    let (_, _, out) = press(&blue(), (80, 24), vec![key(KeyCode::Char('3'))]);
    assert!(out.starts_with("\x1b[7m  1  Blue"), "{out:?}");
    let plain = out.replace("\x1b[7m", "").replace("\x1b[0m", "");
    let wanted = wanted.replace('\n', "\r\n");
    assert_eq!(plain, format!("{wanted}\r\npick 1-4 › 3"));
    let (_, _, out) = press(&blue()[..1], (80, 24), vec![key(KeyCode::Esc)]);
    assert!(out.ends_with("\r\npick 1 › "), "{out:?}");
}

/// It is drawn over itself, also when a smaller window has wrapped its lines.
#[test]
fn arrows_move_the_marked_row() {
    let down = key(KeyCode::Down);
    let esc = key(KeyCode::Esc);
    let (_, _, out) = press(&blue(), (80, 24), vec![down.clone(), esc.clone()]);
    let (_, again) = out.split_once("\x1b[4A\r\x1b[J").expect("4 lines up");
    assert!(again.contains("\x1b[7m  2  Blue Train"), "{again:?}");
    let (_, _, out) = press(&blue(), (80, 24), vec![Event::Resize(40, 20), down, esc]);
    let (_, again) = out.split_once("\x1b[8A\r\x1b[J").expect("8 lines up");
    let lines = again.lines().map(|line| line.replace("\x1b[7m", ""));
    for line in lines.map(|line| line.replace("\x1b[0m", "")) {
        assert!(line.width() < 40, "{line:?}");
    }
}

#[test]
fn a_low_window_shows_the_rows_around_the_marked_one() {
    let down = key(KeyCode::Down);
    let keys = vec![down.clone(), down.clone(), key(KeyCode::Char('1'))];
    let (picked, _, out) = press(&blue(), (80, 3), keys);
    // also a row that is not shown
    assert_eq!(picked, Some(1));
    let screens: Vec<_> = out.split("\x1b[2A\r\x1b[J").collect();
    let shown = |screen: &str| {
        let rows = blue().into_iter().map(|choice| choice.n);
        rows.filter(|n| screen.contains(&format!("  {n}  ")))
            .collect::<Vec<_>>()
    };
    let shown: Vec<_> = screens.into_iter().map(shown).collect();
    assert_eq!(shown, [[1, 2], [1, 2], [2, 3]]);
    // made lower while it is open
    let keys = vec![Event::Resize(80, 2), down, key(KeyCode::Esc)];
    let (_, _, out) = press(&blue(), (80, 24), keys);
    let last = out.rsplit("\x1b[J").next().unwrap();
    assert_eq!(last.lines().count(), 2, "{last:?}");
}

#[test]
fn several_kinds_are_named() {
    let mut rows = vec![
        choice(1, "Blue", "12 albums", None),
        choice(2, "Blue", "Joni Mitchell", Some(1971)),
    ];
    rows[0].kind = Kind::Artist;
    let wanted = "  1  Blue                    12 albums               artist
  2  Blue                    Joni Mitchell     1971  album";
    assert_eq!(list(&rows, Some(80)).join("\n"), wanted);
}

#[test]
fn narrow_terminals_cut_the_names() {
    let rows = [
        choice(1, "Selected Ambient Works 85-92", "Aphex Twin", Some(1992)),
        choice(2, "戦場のメリークリスマス", "坂本龍一", Some(1983)),
    ];
    for width in 1..90 {
        for line in list(&rows, Some(width)) {
            assert!(line.width() < usize::from(width.max(2)), "{width}: {line}");
        }
    }
    let wanted = "  1  Selected Ambient …  Aphex T…  1992
  2  戦場のメリークリ…   坂本龍一  1983";
    assert_eq!(list(&rows, Some(40)).join("\n"), wanted);
    // a pipe has no width
    let whole = &list(&rows, None)[0];
    assert!(whole.contains("Works 85-92  Aphex Twin"), "{whole}");
}

/// Tags can hold anything.
#[test]
fn names_cannot_steer_the_terminal() {
    let rows = [choice(
        1,
        "Bl\x1b[2Jue\r\n\u{202e}\u{61c}",
        "A\u{9b}1mda",
        None,
    )];
    let wanted = ["  1  Bl[2Jue                 A1mda"];
    assert_eq!(list(&rows, Some(80)), wanted);
}

#[test]
fn without_a_terminal_it_is_ambiguous() {
    let Err(err) = pick(&blue(), false) else {
        panic!("it picked");
    };
    assert_eq!(err.exit_code(), 2);
    assert!(matches!(err, PickError::Ambiguous(choices) if choices == blue()));
}

/// On a pseudo-terminal, in a process of its own.
mod terminal {
    use std::fs::File;
    use std::io::{self, Read, Write};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::process::{Child, Command, ExitStatus, Stdio};
    use std::sync::mpsc::channel;
    use std::time::{Duration, Instant};

    use tagave::pick::{pick, pick_from};

    const HOW: &str = "TAGAVE_PICK_TEST";
    /// Only a hang takes this long.
    const PATIENCE: Duration = Duration::from_secs(20);

    /// What the child does; the test below runs it.
    #[test]
    #[ignore = "needs a pseudo-terminal"]
    fn child() {
        let picked = match std::env::var(HOW).as_deref() {
            Ok("keys") => pick(&super::blue(), true),
            Ok("error") => pick_from(&super::blue(), || {
                crossterm::event::read()?;
                Err(io::ErrorKind::Other.into())
            }),
            Ok("panic") => pick_from(&super::blue(), || {
                crossterm::event::read()?;
                panic!("on purpose")
            }),
            _ => return,
        };
        std::process::exit(match picked {
            Ok(None) => 10,
            Ok(Some(n)) => 10 + n as i32,
            Err(err) => err.exit_code(),
        });
    }

    fn open() -> (File, OwnedFd) {
        let (mut master, mut slave) = (0, 0);
        let none = std::ptr::null_mut::<libc::c_void>();
        // SAFETY: two ints to write to; no name, settings or size
        let opened = unsafe {
            libc::openpty(
                &mut master,
                &mut slave,
                none.cast(),
                none.cast(),
                none.cast(),
            )
        };
        assert_eq!(opened, 0);
        // SAFETY: just opened, and nothing else has them
        unsafe { (File::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) }
    }

    fn settings(tty: &OwnedFd) -> String {
        // SAFETY: termios is plain data, and `tty` is open
        let now = unsafe {
            let mut now: libc::termios = std::mem::zeroed();
            assert_eq!(libc::tcgetattr(tty.as_raw_fd(), &mut now), 0);
            now
        };
        let flags = [now.c_iflag, now.c_oflag, now.c_cflag, now.c_lflag];
        format!("{flags:x?} {:?}", now.c_cc)
    }

    fn ends(child: &mut Child) -> Option<ExitStatus> {
        let start = Instant::now();
        while start.elapsed() < PATIENCE {
            if let Some(status) = child.try_wait().unwrap() {
                return Some(status);
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        let _ = child.kill();
        let _ = child.wait();
        None
    }

    #[test]
    fn it_is_left_as_it_was() {
        for (how, key, wanted) in [
            ("keys", "3", 13),
            ("keys", "\x1b[B\r", 12),
            ("keys", "\x1b", 10),
            // Ctrl-C
            ("keys", "\x03", 10),
            ("error", "x", 1),
            // the test harness's own
            ("panic", "x", 101),
        ] {
            let (mut master, slave) = open();
            let before = settings(&slave);
            let mut child = Command::new(std::env::current_exe().unwrap())
                .args(["terminal::child", "--exact", "--ignored", "--nocapture"])
                .env(HOW, how)
                .stdin(slave.try_clone().unwrap())
                .stdout(Stdio::null())
                .stderr(slave.try_clone().unwrap())
                .spawn()
                .unwrap();
            let (to, shown) = channel();
            let mut screen = master.try_clone().unwrap();
            std::thread::spawn(move || {
                let mut buf = [0; 1024];
                while let Ok(n @ 1..) = screen.read(&mut buf) {
                    let _ = to.send(buf[..n].to_vec());
                }
            });
            let mut text = Vec::new();
            while !String::from_utf8_lossy(&text).contains("pick 1-4 › ") {
                let Ok(more) = shown.recv_timeout(PATIENCE) else {
                    let _ = child.kill();
                    panic!("no list: {}", String::from_utf8_lossy(&text));
                };
                text.extend(more);
            }
            assert_ne!(settings(&slave), before, "keys come one by one");
            master.write_all(key.as_bytes()).unwrap();
            let status = ends(&mut child).expect("it ends");
            assert_eq!(status.code(), Some(wanted), "{how} {key:?}");
            assert_eq!(settings(&slave), before, "{how} {key:?}");
        }
    }
}
