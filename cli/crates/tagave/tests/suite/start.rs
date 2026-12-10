//! Starting and stopping the daemon, as a process of its own.

use std::io::Read;
use std::os::fd::AsRawFd;
use std::process::Stdio;
use std::sync::atomic::Ordering;

use crate::term::{Home, command, finish, hold, stub};
use crate::*;

async fn served() -> (Fake, Home) {
    let fake = Fake::default();
    fake.world().tracks = vec![track(1, "a", 1, 60_000), track(2, "a", 2, 60_000)];
    fake.world().albums = vec![album_hit("a", "Blue", "Ada", 0, 0)];
    let server = fake.serve().await;
    (fake, Home::new(Some(&server)))
}

#[tokio::test(flavor = "multi_thread")]
async fn a_command_starts_the_daemon_and_leaves_it_playing() {
    let (_fake, home) = served().await;
    // a script's `$(tagave play …)` waits for every copy of stdout to close
    home.run(&["play", "album", "blue"]).await.says("");
    assert!(home.daemon_lives());
    let now = home.run(&["now"]).await;
    assert!(
        now.out.starts_with("Playing  Track 1 · Ada · a  0:0"),
        "{now:?}"
    );
    let running = "The player is already running\n";
    home.run(&["daemon"]).await.fails(3, running);
    home.run(&["daemon", "--detach"]).await.fails(3, running);
    home.run(&["quit"]).await.says("");
    assert!(!home.run(&["quit"]).await.err.contains("player"));
    assert!(!home.daemon_lives());
    home.run(&["daemon", "--detach"]).await.says("");
    assert!(home.daemon_lives());
}

/// A daemon started without a login session (cron, ssh) and a command in
/// one, or the other way round: one daemon, wherever the runtime folder is.
#[tokio::test(flavor = "multi_thread")]
async fn with_or_without_a_login_session_it_is_the_same_daemon() {
    let (_fake, home) = served().await;
    let mut cron = command(home.path(), &["play", "album", "blue"]);
    cron.env_remove("XDG_RUNTIME_DIR");
    finish(cron, "").await.says("");
    let now = home.run(&["now"]).await;
    assert!(now.out.starts_with("Playing"), "{now:?}");
    let mut elsewhere = command(home.path(), &["quit"]);
    elsewhere.env("XDG_RUNTIME_DIR", home.path().join("other"));
    finish(elsewhere, "").await.says("");
    assert!(!home.daemon_lives());
}

/// A home folder whose path leaves no room for the socket's: said in one
/// line, with the path, by the command and by the daemon.
#[tokio::test(flavor = "multi_thread")]
async fn a_socket_path_too_long_is_said() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("h".repeat(110));
    std::fs::create_dir(&home).unwrap();
    for args in [&["now"][..], &["daemon"]] {
        let run = finish(command(&home, args), "").await;
        assert_eq!(run.code, 1, "{run:?}");
        assert!(
            run.err.contains("too long for the player's socket"),
            "{run:?}"
        );
        assert!(run.err.contains(&*home.to_string_lossy()), "{run:?}");
        assert_eq!(run.err.lines().count(), 1, "{run:?}");
    }
}

/// `(flock 9; tagave play) 9>lock` must not stay locked while music plays.
#[tokio::test(flavor = "multi_thread")]
async fn the_daemon_keeps_none_of_a_script_s_files() {
    let (_fake, home) = served().await;
    let (mut from, to) = std::io::pipe().unwrap();
    // SAFETY: `to` is open
    let inherited = unsafe { libc::fcntl(to.as_raw_fd(), libc::F_SETFD, 0) };
    assert_eq!(inherited, 0);
    home.run(&["config", "get", "name"]).await.says("Desk\n");
    drop(to);
    let (done, closed) = std::sync::mpsc::channel();
    std::thread::spawn(move || done.send(from.read(&mut [0]).unwrap()));
    assert_eq!(closed.recv_timeout(Duration::from_secs(30)), Ok(0));
    assert!(home.daemon_lives());
}

#[tokio::test(flavor = "multi_thread")]
async fn commands_at_the_same_moment_share_one_daemon() {
    let (_fake, home) = served().await;
    for _ in 0..3 {
        let name = ["config", "get", "name"];
        let all = tokio::join!(
            home.run(&name),
            home.run(&name),
            home.run(&name),
            home.run(&name)
        );
        for out in [all.0, all.1, all.2, all.3] {
            out.says("Desk\n");
        }
        home.run(&["quit"]).await.says("");
    }
}

/// The old daemon still has the socket, and then the lock.
#[tokio::test(flavor = "multi_thread")]
async fn a_command_right_after_a_quit_gets_the_next_daemon() {
    let (_fake, home) = served().await;
    home.run(&["play", "album", "blue"]).await.says("");
    for _ in 0..5 {
        let mut client = rig::Client::connect(&home.socket()).await;
        client.call("quit", json!({})).await.unwrap();
        home.run(&["config", "get", "name"]).await.says("Desk\n");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn why_the_daemon_did_not_start() {
    let home = Home::new(None);
    let config = home.paths().config;
    std::fs::create_dir_all(config.parent().unwrap()).unwrap();
    std::fs::write(&config, "name = \"Desk\"\ncrossfade = 99\n").unwrap();
    home.run(&["now"])
        .await
        .fails(1, "crossfade: 0 to 12 seconds\n");
    home.run(&["daemon", "--detach"])
        .await
        .fails(1, "crossfade: 0 to 12 seconds\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn signed_out() {
    let home = Home::new(None);
    for args in [
        &["now"][..],
        &["play", "blue"],
        &["whoami"],
        &["queue", "--json"],
    ] {
        home.run(args).await.fails(5, "Not signed in\n");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_locked_keychain() {
    let (_fake, home) = served().await;
    for args in [&["now"][..], &["whoami"], &["login"]] {
        let mut locked = command(home.path(), args);
        locked.env("TAGAVE_TEST", "locked");
        let locked = finish(locked, "").await;
        locked.fails(1, "Keychain locked: unlock it, then tagave login\n");
    }
}

/// The lock is free a moment after the socket is gone.
#[tokio::test(flavor = "multi_thread")]
async fn a_daemon_that_is_stopping_is_waited_for() {
    let home = Home::new(None);
    stub(&home, 1);
    let free = hold(&home, "lock");
    home.run(&["quit"]).await.says("");
    assert!(free.load(Ordering::Acquire));
    // and one to come
    hold(&home, "lock");
    home.run(&["daemon", "--detach"]).await.says("");
    assert!(home.daemon_lives());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_service_is_only_shown() {
    let home = Home::new(None);
    let shown = home.run(&["service", "install", "--dry-run"]).await;
    let label = if cfg!(target_os = "macos") {
        "<string>dev.tagave.daemon</string>"
    } else {
        "ExecStart="
    };
    assert!(shown.code == 0 && shown.out.contains(label), "{shown:?}");
    assert!(shown.out.contains(env!("CARGO_BIN_EXE_tagave")));
    // nothing there, so nothing is run
    home.run(&["service", "remove"]).await.says("");
    assert_eq!(std::fs::read_dir(home.path()).unwrap().count(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn usage() {
    let home = Home::new(None);
    let help = home.run(&["--help"]).await;
    assert_eq!((help.code, &*help.err), (0, ""));
    for name in [
        "login", "logout", "whoami", "play", "pause", "toggle", "stop", "next", "prev", "seek",
        "vol", "now", "queue", "search", "devices", "send", "here", "events", "config", "outputs",
        "daemon", "quit", "service",
    ] {
        assert!(
            help.out.contains(&format!("\n  {name} ")),
            "{name}: {}",
            help.out
        );
    }
    assert_eq!(home.run(&["--version"]).await.out, "tagave 0.1.0\n");
    // 2 is for names
    home.run(&["nope"])
        .await
        .fails(1, "unrecognized subcommand 'nope'\n");
    home.run(&["send"]).await.fails(
        1,
        "the following required arguments were not provided: <DEVICE>...\n",
    );
    let mut quiet = command(home.path(), &["nope"]);
    quiet.stderr(Stdio::null());
    assert_eq!(quiet.status().unwrap().code(), Some(1));
}
