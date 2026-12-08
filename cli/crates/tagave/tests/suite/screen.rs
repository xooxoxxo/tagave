//! The now-playing screen on a pseudo-terminal: how it opens, and that every
//! way out leaves the terminal as it was.

use std::process::Stdio;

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
