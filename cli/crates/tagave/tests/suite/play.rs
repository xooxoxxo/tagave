//! Playing, steering and the queue's commands.

use crate::term::Screen;
use crate::*;

const LIST: &str = concat!(
    "  1  Almost Blue             Ada               1959\n",
    "  2  Kind of Blue            Ada               1959\n",
);

#[tokio::test(flavor = "multi_thread")]
async fn by_name() {
    let rig = desk().await;
    tagave(&rig, "play album blue").await.fails(2, LIST);
    assert_eq!(queue(&rig).await, " at -1");
    tagave(&rig, "play album blue --pick 2").await.says("");
    assert_eq!(queue(&rig).await, "3 at 0");
    tagave(&rig, "play --first blue").await.says("");
    assert_eq!(queue(&rig).await, "1 2 at 0");
    tagave(&rig, "play playlist work").await.says("");
    assert_eq!(queue(&rig).await, "2 at 0");
    tagave(&rig, "play album blue --pick 7")
        .await
        .fails(2, LIST);
    tagave(&rig, "play artist zz top")
        .await
        .fails(1, "No match: zz top\n");
    assert_eq!(tagave(&rig, "play album").await.code, 1);
    tagave(&rig, "pause").await.says("");
    tagave(&rig, "play").await.says("");
    assert!(rig.now().await.starts_with("0 playing"));
}

/// The server sends at most 300 tracks, and never how many there are.
#[tokio::test(flavor = "multi_thread")]
async fn a_queue_that_was_cut_says_so() {
    let rig = desk().await;
    rig.fake.world().artists = vec![fake::artist_hit(None, "Ada", 0)];
    for args in [
        "play artist ada",
        "queue add artist ada",
        "play artist ada --shuffle",
    ] {
        tagave(&rig, args)
            .await
            .says("Queued 3 tracks, limit reached\n");
    }
}

/// A queue holds 2000 tracks.
#[tokio::test(flavor = "multi_thread")]
async fn an_album_longer_than_a_queue_says_how_long() {
    let rig = desk().await;
    let copy = |n| fake::Track {
        n,
        ..track(1, "a", n, 100)
    };
    rig.fake.world().tracks = (1..=2001).map(copy).collect();
    tagave(&rig, "play album almost --first")
        .await
        .says("Queued 2000 of 2001 tracks\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn on_a_terminal_it_asks() {
    let rig = desk().await;
    for (args, key, code, wanted) in [
        (&["play", "album", "blue"][..], "2", 0, "3 at 0"),
        (
            &["queue", "add", "album", "blue"],
            "\x1b[B\r",
            0,
            "3 3 at 0",
        ),
        (&["queue", "next", "album", "blue"], "1", 0, "3 1 2 3 at 0"),
        (&["play", "album", "blue"], "\x03", 1, "3 1 2 3 at 0"),
    ] {
        let mut asked = command(rig.dir.path(), args);
        asked.env("TERM", "xterm");
        let ended = tokio::task::spawn_blocking(move || {
            let mut screen = Screen::new(asked);
            screen.shows("pick 1-2 › ");
            screen.press(key);
            term::ends(&mut screen.child).code()
        });
        assert_eq!(ended.await.unwrap(), Some(code), "{args:?}");
        assert_eq!(queue(&rig).await, wanted, "{args:?}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_signal_while_it_asks_puts_the_terminal_back() {
    use std::os::unix::process::ExitStatusExt;
    let rig = desk().await;
    for signal in [libc::SIGTERM, libc::SIGHUP, libc::SIGINT, libc::SIGQUIT] {
        let asked = command(rig.dir.path(), &["play", "album", "blue"]);
        let ended = tokio::task::spawn_blocking(move || {
            let mut screen = Screen::new(asked);
            screen.shows("pick 1-2 › ");
            assert!(!screen.cooked());
            // SAFETY: a process of ours that was not waited for
            unsafe { libc::kill(screen.child.id() as i32, signal) };
            let ended = term::ends(&mut screen.child);
            (ended.signal(), screen.cooked())
        });
        assert_eq!(ended.await.unwrap(), (Some(signal), true));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn steering() {
    let rig = playing().await;
    for (args, wanted) in [
        ("seek 1:30", "0 playing 90000"),
        ("seek -10", "0 playing 80000"),
        ("seek --on here +1:00", "0 playing 140000"),
        ("seek 5 --on desk", "0 playing 5000"),
        ("pause", "0 paused 5000"),
        ("toggle", "0 playing 5000"),
        ("next", "1 playing 0"),
        ("prev", "0 playing 0"),
        ("stop", "0 stopped 0"),
    ] {
        tagave(&rig, args).await.says("");
        let now = rig.now().await;
        assert_eq!(now, wanted, "{args}");
    }
    for (args, wanted) in [
        ("vol 40", 40),
        ("vol +5", 45),
        ("vol -15", 30),
        ("vol +100", 100),
    ] {
        tagave(&rig, args).await.says("");
        assert_eq!(
            rig.ok("status", json!({})).await["volume"],
            wanted,
            "{args}"
        );
    }
    for args in [
        "seek 1:75",
        "seek x",
        "seek 25:00:00",
        "seek",
        "vol 101",
        "vol ++5",
        "vol loud",
    ] {
        let out = tagave(&rig, args).await;
        assert_eq!((out.code, &*out.out), (1, ""), "{args}");
        assert_eq!(out.err.matches('\n').count(), 1, "{}", out.err);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_queue_s_numbers_start_at_1() {
    let rig = playing().await;
    tagave(&rig, "queue add album kind --first").await.says("");
    tagave(&rig, "queue add album kind --pick 2").await.says("");
    assert_eq!(queue(&rig).await, "1 2 1 2 3 at 0");
    tagave(&rig, "queue rm 3 4").await.says("");
    assert_eq!(queue(&rig).await, "1 2 3 at 0");
    tagave(&rig, "queue mv 3 2").await.says("");
    assert_eq!(queue(&rig).await, "1 3 2 at 0");
    tagave(&rig, "queue jump 2").await.says("");
    assert_eq!(queue(&rig).await, "1 3 2 at 1");
    for args in ["queue jump 4", "queue rm 1 9", "queue mv 1 4"] {
        tagave(&rig, args)
            .await
            .fails(1, "No such number in the queue\n");
    }
    assert_eq!(tagave(&rig, "queue rm 0").await.code, 1);
    assert_eq!(queue(&rig).await, "1 3 2 at 1");
    tagave(&rig, "queue clear").await.says("");
    assert_eq!(queue(&rig).await, " at -1");
}

#[tokio::test(flavor = "multi_thread")]
async fn other_devices() {
    let rig = playing().await;
    joins(&rig, KITCHEN).await;
    let answers = |how| {
        rig.fake
            .world()
            .presence
            .answers
            .insert(KITCHEN.into(), how)
    };
    answers("playing");
    tagave(&rig, "send kitchen").await.says("");
    until(|| {
        !rig.fake.world().presence.handoffs.is_empty()
            || !rig.fake.world().presence.commands.is_empty()
    })
    .await;
    tagave(&rig, "here").await.says("");
    assert!(rig.now().await.starts_with("0 playing"));
    answers("blocked");
    let tap = "Kitchen: waiting for a tap\n";
    tagave(&rig, "play album almost --first --on kitchen")
        .await
        .says(tap);
    tagave(&rig, "here").await.says("");
    tagave(&rig, "send kitchen").await.says(tap);

    tagave(&rig, "send garage")
        .await
        .fails(1, "No such device: garage\n");
    joins(&rig, "kitchen-radio").await;
    let two = tagave(&rig, "pause --on kitch").await;
    assert_eq!((two.code, &*two.out), (2, ""));
    assert!(two.err.contains("kitchen-radio"), "{}", two.err);
    leaves(&rig, "kitchen-radio").await;
    tagave(&rig, "pause --on kitchen-radio")
        .await
        .fails(6, "kitchen-radio: not online\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_without_a_player() {
    let rig = desk().await;
    rig.fake.world().no_player = true;
    let gone = "The player is not installed on this server\n";
    tagave(&rig, "play album blue").await.fails(4, gone);
}

/// `play` can take half a minute: one label, gone again afterwards.
#[tokio::test(flavor = "multi_thread")]
async fn a_slow_answer_shows_a_label() {
    let rig = desk().await;
    rig.fake.world().slow_albums = vec!["b".into()];
    let slow = command(rig.dir.path(), &["play", "album", "blue", "--pick", "2"]);
    let fake = rig.fake.clone();
    let shown = tokio::task::spawn_blocking(move || {
        let mut screen = Screen::new(slow);
        screen.shows("waiting…");
        fake.world().slow_albums.clear();
        let text = screen.shows("\r\x1b[K");
        assert_eq!(text, "waiting…\r\x1b[K");
        term::ends(&mut screen.child).code()
    });
    assert_eq!(shown.await.unwrap(), Some(0));
}
