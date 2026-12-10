//! The now-playing screen on a pseudo-terminal: how it opens, and that every
//! way out leaves the terminal as it was.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixListener;
use std::process::Stdio;
use std::time::Instant;

use crate::term::{Home, Screen, ends};
use crate::*;

const ENTER: &str = "\x1b[?1049h";
const LEAVE: &str = "\x1b[?25h\x1b[?1049l";

/// Runs `test` outside the runtime's threads, with the screen open.
async fn open<T: Send + 'static>(
    home: &std::path::Path,
    test: impl FnOnce(Screen) -> T + Send + 'static,
) -> T {
    let command = command(home, &[]);
    let run = move || test(Screen::new(command));
    tokio::task::spawn_blocking(run).await.unwrap()
}

/// It ended so, and the terminal is as it was.
#[track_caller]
fn left(screen: &mut Screen, code: i32) {
    assert_eq!(ends(&mut screen.child).code(), Some(code));
    let shown = screen.shows(LEAVE);
    let after = shown.rsplit(LEAVE).next().unwrap();
    assert!(!after.contains('\x1b'), "{after:?}");
    assert!(screen.cooked());
}

#[tokio::test(flavor = "multi_thread")]
async fn keys_steer_and_leaving_keeps_the_music() {
    let rig = playing().await;
    let path = rig.dir.path().to_owned();
    open(&path, |mut screen| {
        screen.shows(ENTER);
        screen.displays("Track 1");
        assert!(!screen.cooked());
        screen.press("n");
        screen.displays("Track 2");
        // an answer of the terminal's that comes late is no key
        screen.press("\x1b]11;rgb:ffff/ffff/ffff\x1b\\\x1b[?62;22c");
        // and a command right before leaving is still done
        screen.press("pq");
        left(&mut screen, 0);
    })
    .await;
    let status = rig.ok("status", json!({})).await;
    assert_eq!(
        (&status["state"], &status["index"]),
        (&json!("playing"), &json!(0))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn the_layout_is_kept() {
    let rig = playing().await;
    for (before, after) in [("column", "panes"), ("panes", "column")] {
        let mark = |layout| {
            if layout == "panes" {
                "┌ Queue "
            } else {
                "? keys"
            }
        };
        open(rig.dir.path(), move |mut screen| {
            let shown = screen.displays("This terminal");
            assert!(shown.contains(mark(before)), "{shown}");
            screen.press("L");
            screen.displays(mark(after));
            screen.press("\x1b");
            left(&mut screen, 0);
        })
        .await;
        for _ in 0..1000 {
            let layout = rig.ok("config.get", json!({ "key": "layout" })).await;
            if layout["value"] == after {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let layout = rig.ok("config.get", json!({ "key": "layout" })).await;
        assert_eq!(layout["value"], after);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn every_way_out_restores_the_terminal() {
    let rig = playing().await;
    for (key, signal, code) in [
        ("\x03", 0, 0),
        ("\x1b", 0, 0),
        ("", libc::SIGTERM, 128 + libc::SIGTERM),
        ("", libc::SIGHUP, 128 + libc::SIGHUP),
        ("", libc::SIGINT, 128 + libc::SIGINT),
    ] {
        open(rig.dir.path(), move |mut screen| {
            screen.displays("Track 1");
            assert!(!screen.cooked());
            if signal == 0 {
                screen.press(key);
            } else {
                // SAFETY: a process of ours that was not waited for
                unsafe { libc::kill(screen.child.id() as i32, signal) };
            }
            left(&mut screen, code);
        })
        .await;
    }
}

/// The label comes, nothing starts the daemon again, and the next one that
/// runs is found.
#[tokio::test(flavor = "multi_thread")]
async fn the_daemon_goes_and_comes_back() {
    let fake = Fake::default();
    fake.world().tracks = vec![track(1, "a", 1, 60_000)];
    fake.world().albums = vec![album_hit("a", "Blue", "Ada", 0, 0)];
    let home = Home::new(Some(&fake.serve().await));
    let run = |args: &[&str]| {
        let mut command = command(home.path(), args);
        command.stdout(Stdio::null()).stderr(Stdio::null());
        command
    };
    let mut steps = [
        run(&["quit"]),
        run(&["daemon", "--detach"]),
        run(&["play", "album", "blue"]),
        run(&["quit"]),
    ];
    let socket = home.socket();
    open(home.path(), move |mut screen| {
        let lives = || std::os::unix::net::UnixStream::connect(&socket).is_ok();
        let mut step = |n: usize| assert!(ends(&mut steps[n].spawn().unwrap()).success());
        screen.displays("Nothing playing");
        assert!(lives(), "the screen starts it");
        step(0);
        screen.displays("The player stopped");
        // longer than it takes to look for it again
        std::thread::sleep(Duration::from_millis(1200));
        assert!(!lives());
        step(1);
        screen.displays("Nothing playing");
        step(2);
        screen.displays("Track 1");
        step(3);
        screen.displays("The player stopped");
        screen.press("q");
        left(&mut screen, 0);
        assert!(!lives());
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn not_signed_in() {
    let home = Home::new(None);
    open(home.path(), |mut screen| {
        screen.displays("Not signed in");
        screen.press("q");
        left(&mut screen, 0);
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_terminal_it_prints_the_help() {
    let home = Home::new(None);
    let out = home.run(&[]).await;
    assert_eq!((out.code, &*out.err), (0, ""));
    assert!(out.out.contains("Usage: tagave"), "{out:?}");
    let mut dumb = command(home.path(), &[]);
    dumb.env("TERM", "dumb");
    let run = move || {
        let mut screen = Screen::new(dumb);
        let shown = screen.shows("Usage: tagave");
        assert!(!shown.contains('\x1b'));
        assert!(ends(&mut screen.child).success());
    };
    tokio::task::spawn_blocking(run).await.unwrap();
    assert!(!home.daemon_lives());
}

/// Panes, with a cover for what plays.
async fn with_cover() -> Rig {
    let rig = desk().await;
    let cover = fake::Cover {
        status: 200,
        mime: "image/jpeg",
        body: include_bytes!("../fixtures/cover.jpg").to_vec(),
    };
    rig.fake.world().covers.insert("a".into(), cover);
    tagave(&rig, "play album a almost --first").await.says("");
    let panes = json!({ "key": "layout", "value": "panes" });
    rig.ok("config.set", panes).await;
    rig
}

/// Ends in no control string, on the normal screen, with the cursor, and
/// without bracketed paste.
#[track_caller]
fn restored(bytes: &str) {
    let mut string = false;
    let mut modes = std::collections::HashMap::new();
    let mut chars = bytes.chars();
    while let Some(c) = chars.next() {
        match c {
            '\x18' | '\x07' => string = false,
            '\x1b' => match chars.next() {
                Some(']' | '_') => string = true,
                Some('[') => {
                    let mut mode = String::new();
                    let last = chars.by_ref().find(|c| {
                        mode.push(*c);
                        ('@'..='~').contains(c)
                    });
                    mode.pop();
                    modes.insert(mode, last);
                    string = false;
                }
                _ => string = false,
            },
            _ => {}
        }
    }
    assert!(!string, "an unfinished string");
    for (mode, wanted) in [("?1049", 'l'), ("?25", 'h'), ("?2004", 'l')] {
        assert_eq!(modes.get(mode), Some(&Some(wanted)), "{mode}");
    }
}

/// A terminal that stops reading: at the start, or in the middle of the cover.
#[tokio::test(flavor = "multi_thread")]
async fn a_terminal_that_does_not_read() {
    let rig = with_cover().await;
    for (program, mark) in [
        ("", "\x1b[?1049h"),
        ("iTerm.app", "1337;File"),
        ("kitty", "\x1b_Ga=T"),
    ] {
        for signal in [0, libc::SIGTERM] {
            let mut command = command(rig.dir.path(), &[]);
            command.env("TERM_PROGRAM", program);
            let run = move || {
                let mut screen = Screen::until(command, Some(mark));
                if program == "kitty" {
                    screen.press("\x1b_Gi=31;OK\x1b\\\x1b[?62c");
                }
                screen.shows(mark);
                // the terminal fills up
                std::thread::sleep(Duration::from_millis(600));
                let start = Instant::now();
                if signal == 0 {
                    screen.press("q");
                } else {
                    // SAFETY: a process of ours that was not waited for
                    unsafe { libc::kill(screen.child.id() as i32, signal) };
                }
                while screen.child.try_wait().unwrap().is_none() {
                    if start.elapsed() > Duration::from_millis(1500) {
                        let _ = screen.child.kill();
                        panic!("{program:?} {signal}: still there");
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                assert!(screen.cooked());
                let shown = screen.rest(LEAVE);
                restored(&shown);
                if program == "kitty" {
                    let end = shown.rsplit("\x1b_Ga=T").next().unwrap();
                    assert!(end.contains("m=0;\x1b\\\x1b_Ga=d,"), "the transfer ends");
                }
            };
            tokio::task::spawn_blocking(run).await.unwrap();
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn over_ssh_the_cover_is_half_blocks() {
    let rig = with_cover().await;
    for name in ["SSH_TTY", "SSH_CONNECTION"] {
        let mut command = command(rig.dir.path(), &[]);
        command.env("TERM_PROGRAM", "iTerm.app").env(name, "x");
        let run = move || {
            let mut screen = Screen::new(command);
            screen.displays("▀▀▀");
            screen.press("q");
            left(&mut screen, 0);
            assert!(!screen.shows(LEAVE).contains("1337;"));
        };
        tokio::task::spawn_blocking(run).await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_panic_restores_the_terminal() {
    let rig = playing().await;
    let mut command = command(rig.dir.path(), &[]);
    command.env("TAGAVE_TEST_PANIC", "1");
    let run = move || {
        let mut screen = Screen::new(command);
        assert_eq!(ends(&mut screen.child).code(), Some(101));
        screen.shows("the test asked for it");
        // and what a buffer still held
        std::thread::sleep(Duration::from_millis(50));
        let shown = screen.shows("\n");
        let after = shown.rsplit(LEAVE).next().unwrap();
        assert!(!after.contains('\x1b'), "{after:?}");
        restored(&shown);
        assert!(screen.cooked());
    };
    tokio::task::spawn_blocking(run).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn pasted_text_is_no_keys() {
    let rig = playing().await;
    open(rig.dir.path(), |mut screen| {
        screen.displays("Track 1");
        screen.press("\x1b[200~nq\r\x1b[201~");
        screen.press("/");
        screen.press("\x1b[200~kind of\r\nblue q\x1b[201~");
        screen.displays("/ kind of blue q");
        screen.press("\x1b");
        screen.displays("Track 1");
        screen.press("q");
        left(&mut screen, 0);
        restored(&screen.shows(LEAVE));
    })
    .await;
}

/// Something at the daemon's socket that takes every request, and answers
/// after `wait` gives a time; never when it gives none.
fn answering(home: &Home, wait: fn(&str) -> Option<u64>) {
    let socket = home.socket();
    std::fs::create_dir_all(socket.parent().unwrap()).unwrap();
    let listener = UnixListener::bind(&socket).unwrap();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let stream = stream.unwrap();
            std::thread::spawn(move || {
                let mut to = stream.try_clone().unwrap();
                for line in BufReader::new(stream).lines() {
                    let request: Value = serde_json::from_str(&line.unwrap()).unwrap();
                    if let Some(ms) = wait(request["cmd"].as_str().unwrap()) {
                        std::thread::sleep(Duration::from_millis(ms));
                        let _ = writeln!(to, "{}", json!({ "id": request["id"], "ok": true }));
                    }
                }
            });
        }
    });
}

/// While the last command is waited for, the shell has the keys again.
#[tokio::test(flavor = "multi_thread")]
async fn what_is_typed_after_leaving_is_the_shell_s() {
    let home = Home(term::home());
    answering(&home, |cmd| (cmd != "toggle").then_some(0));
    open(home.path(), |mut screen| {
        screen.press("\x1b[?62c");
        screen.displays("waiting…");
        screen.press(" q");
        screen.shows(LEAVE);
        std::thread::sleep(Duration::from_millis(100));
        assert!(screen.child.try_wait().unwrap().is_none(), "it still waits");
        screen.press("ls\n");
        left(&mut screen, 0);
        assert_eq!(screen.typed(), "ls\n");
    })
    .await;
    std::fs::remove_file(home.socket()).unwrap();
}

/// A daemon that another command started, and that is slow to say hello.
#[tokio::test(flavor = "multi_thread")]
async fn a_slow_start_writes_no_label() {
    let home = Home(term::home());
    let lock = home.socket().with_extension("lock");
    std::fs::create_dir_all(lock.parent().unwrap()).unwrap();
    let lock = std::fs::File::create(lock).unwrap();
    lock.lock().unwrap();
    let mut screen = Screen::new(command(home.path(), &[]));
    tokio::time::sleep(Duration::from_millis(500)).await;
    answering(&home, |cmd| {
        Some(if cmd == "config.get" { 1300 } else { 0 })
    });
    tokio::time::sleep(Duration::from_millis(1600)).await;
    screen.press("q");
    let shown = tokio::task::spawn_blocking(move || {
        left(&mut screen, 0);
        screen.shows(LEAVE)
    });
    assert!(!shown.await.unwrap().contains("\r\x1b[K"));
    std::fs::remove_file(home.socket()).unwrap();
}

/// The cover goes from the view while the terminal is still taking it.
#[tokio::test(flavor = "multi_thread")]
async fn a_cover_that_is_not_wanted_any_more_is_broken_off() {
    let rig = with_cover().await;
    for (program, mark, end) in [
        ("iTerm.app", "1337;File", "\x18\x1b\\\x1b8"),
        (
            "kitty",
            "\x1b_Ga=T",
            "\x18\x1b\\\x1b_Gq=2,m=0;\x1b\\\x1b_Ga=d,",
        ),
    ] {
        let mut command = command(rig.dir.path(), &[]);
        command.env("TERM_PROGRAM", program);
        let run = move || {
            let mut screen = Screen::until(command, Some(mark));
            if program == "kitty" {
                screen.press("\x1b_Gi=31;OK\x1b\\\x1b[?62c");
            }
            screen.shows(mark);
            std::thread::sleep(Duration::from_millis(300));
            // no art in the column
            screen.press("L");
            std::thread::sleep(Duration::from_millis(300));
            screen.rest("space");
            assert!(screen.shows("space").contains(end), "{program}");
            screen.press("Lq");
            left(&mut screen, 0);
            restored(&screen.shows(LEAVE));
        };
        tokio::task::spawn_blocking(run).await.unwrap();
        let panes = json!({ "key": "layout", "value": "panes" });
        rig.ok("config.set", panes).await;
    }
}
