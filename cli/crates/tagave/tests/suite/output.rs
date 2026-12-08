//! What the read commands print.

use std::io::{BufRead, BufReader, Read};
use std::process::Stdio;

use tagave::out;

use crate::term::ends;
use crate::*;

#[tokio::test(flavor = "multi_thread")]
async fn now() {
    let rig = desk().await;
    tagave(&rig, "now").await.says("Stopped\n");
    tagave(&rig, "play album almost --first").await.says("");
    rig.hear(2000).await;
    let line = "Playing  Track 1 · Ada · a  0:01 / 3:05  Desk\n";
    let now = tagave(&rig, "now").await;
    now.says(&line.replace(
        "0:01",
        if now.out.contains("0:02") {
            "0:02"
        } else {
            "0:01"
        },
    ));
    assert_eq!(
        data(&rig, "now --json").await,
        rig.ok("status", json!({})).await
    );
    tagave(&rig, "pause").await.says("");
    assert!(
        tagave(&rig, "now")
            .await
            .out
            .starts_with("Paused   Track 1 · ")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn the_queue() {
    let rig = desk().await;
    let empty = tagave(&rig, "queue").await;
    assert_eq!(
        (empty.code, &*empty.out, &*empty.err),
        (0, "", "Queue empty\n")
    );
    tagave(&rig, "play album almost --first").await.says("");
    tagave(&rig, "next").await.says("");
    tagave(&rig, "queue").await.says(concat!(
        "   1  Track 1  Ada  3:05\n",
        "▶  2  Track 2  Ada  1:00\n",
    ));
    let list = data(&rig, "queue --json").await;
    assert_eq!(list, rig.ok("queue.list", json!({})).await);
    assert_eq!(list["index"], 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn devices() {
    let rig = playing().await;
    joins(&rig, KITCHEN).await;
    tagave(&rig, "devices")
        .await
        .says(concat!("▶  1  Desk     this terminal\n", "   2  Kitchen\n",));
    let list = data(&rig, "devices --json").await;
    assert_eq!(list, rig.ok("devices.list", json!({})).await);
    leaves(&rig, KITCHEN).await;
    let list = tagave(&rig, "devices").await.out;
    assert!(list.ends_with("   2  Kitchen  offline\n"), "{list}");
}

#[tokio::test(flavor = "multi_thread")]
async fn search() {
    let rig = desk().await;
    tagave(&rig, "search blue").await.says(concat!(
        "  1  Almost Blue             Ada               1959\n",
        "  2  Kind of Blue            Ada               1959\n",
    ));
    let found = data(&rig, "search blue --json").await;
    assert_eq!(found, rig.ok("search", json!({ "query": ["blue"] })).await);
    rig.fake.world().searches.clear();
    for kind in ["albums", "artists", "tracks", "playlists"] {
        tagave(&rig, &format!("search --{kind} work")).await;
    }
    let searches = rig.fake.world().searches.clone();
    assert_eq!(searches, ["albums work", "artists work", "tracks work"]);
    rig.fake.world().albums.clear();
    let none = tagave(&rig, "search zz top").await;
    assert_eq!((none.code, &*none.err), (0, "No match: zz top\n"));
    assert_eq!(
        data(&rig, "search zz --json").await,
        json!({ "results": [] })
    );
    assert_eq!(tagave(&rig, "search --albums --tracks x").await.code, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn whoami() {
    let rig = desk().await;
    let server = rig.ok("config.get", json!({ "key": "server" })).await;
    let server = server["value"].as_str().unwrap().trim_end_matches('/');
    tagave(&rig, "whoami").await.says(&format!(
        "Server   {server}\nPerson   ada@example.com\nLibrary  Music\nDevice   Desk\n"
    ));
    let who = json!({ "server": server, "person": "ada@example.com",
        "library": { "id": fake::LIBRARY, "name": "Music" },
        "device": { "id": "desk-0001", "name": "Desk" } });
    assert_eq!(data(&rig, "whoami --json").await, who);
    rig.fake.world().signed_out = true;
    tagave(&rig, "whoami").await.fails(5, "Not signed in\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn settings_and_outputs() {
    let rig = playing().await;
    tagave(&rig, "config set crossfade 13")
        .await
        .fails(1, "crossfade: 0 to 12 seconds\n");
    tagave(&rig, "config set crossfade -1")
        .await
        .fails(1, "crossfade: 0 to 12 seconds\n");
    tagave(&rig, "config set crossfade 4").await.says("");
    tagave(&rig, "config get crossfade").await.says("4\n");
    assert_eq!(
        data(&rig, "config get crossfade --json").await,
        json!({ "key": "crossfade", "value": "4" })
    );
    // back to the default
    tagave(&rig, "config set crossfade").await.says("");
    tagave(&rig, "config get crossfade").await.says("0\n");
    tagave(&rig, "config get theme.accent").await.says("");
    tagave(&rig, "config get nope")
        .await
        .fails(1, "nope: unknown key\n");
    tagave(&rig, "outputs")
        .await
        .says("▶  Speakers\n   USB DAC\n");
    let outputs = data(&rig, "outputs --json").await;
    assert_eq!(outputs, rig.ok("outputs.list", json!({})).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn events() {
    let rig = desk().await;
    for (json, wanted) in [
        (false, "track     Track 1 · Ada · a"),
        (true, "\"event\":\"track\""),
    ] {
        let args: &[&str] = if json {
            &["events", "--json"]
        } else {
            &["events"]
        };
        let mut child = command(rig.dir.path(), args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let heard = tokio::task::spawn_blocking(move || {
            lines.find(|line| line.as_ref().unwrap().contains(wanted))
        });
        // until it has subscribed there is nothing to hear
        while !heard.is_finished() {
            rig.play_album("a").await;
            rig.ok("stop", json!({})).await;
        }
        let line = heard.await.unwrap().expect("the stream goes on").unwrap();
        if json {
            let event: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(event["data"]["track"]["title"], "Track 1");
        }
        // its reader is gone
        while child.try_wait().unwrap().is_none() {
            rig.play_album("a").await;
            rig.ok("stop", json!({})).await;
        }
        assert_eq!(ends(&mut child).code(), Some(0));
        let mut err = String::new();
        child.stderr.unwrap().read_to_string(&mut err).unwrap();
        assert_eq!(err, "");
    }
}

/// systemctl and launchctl say what went wrong in several lines.
#[test]
fn an_error_is_one_line() {
    let failure = out::Failure::new("Failed to connect\r\n  See the log.\n");
    assert_eq!(failure.text, "Failed to connect See the log.");
}

#[test]
fn a_narrow_terminal_cuts_the_widest_column() {
    let row = |n, title: &str| out::Row {
        marked: n == 9,
        n: Some(n),
        cells: vec![title.into(), "Ada".into(), "3:05".into()],
    };
    let rows = [row(9, "A very long title"), row(10, "Short")];
    let lines = out::table(&rows, Some(30));
    assert_eq!(
        lines,
        [
            "▶   9  A very lon…  Ada  3:05",
            "   10  Short        Ada  3:05"
        ]
    );
}

/// `tagave queue | head -1`.
#[tokio::test(flavor = "multi_thread")]
async fn a_closed_pipe_ends_quietly() {
    let rig = playing().await;
    for args in [
        &["queue"][..],
        &["now", "--json"],
        &["--help"],
        &["service", "install", "--dry-run"],
    ] {
        let (from, to) = std::io::pipe().unwrap();
        drop(from);
        let mut child = command(rig.dir.path(), args);
        let mut child = child.stdout(to).stderr(Stdio::piped()).spawn().unwrap();
        let status = tokio::task::spawn_blocking(move || {
            let status = ends(&mut child);
            let mut err = String::new();
            child.stderr.unwrap().read_to_string(&mut err).unwrap();
            (status.code(), err)
        });
        assert_eq!(status.await.unwrap(), (Some(0), String::new()), "{args:?}");
    }
}

/// Bell, escape, a C1 control and the right-to-left override.
#[tokio::test(flavor = "multi_thread")]
async fn names_cannot_steer_the_terminal() {
    const BAD: &str = "Bl\u{7}\u{1b}[2Ju\u{9b}e\u{202e}\n";
    let rig = desk().await;
    rig.fake.world().albums = vec![
        album_hit("a", BAD, BAD, 2, 2),
        album_hit("b", BAD, "Ada", 2, 2),
    ];
    joins(&rig, BAD).await;
    for args in [
        "search blue",
        "search blue --json",
        "devices",
        "devices --json",
        "play album blue",
        "play album zz --on Bl",
    ] {
        let out = tagave(&rig, args).await;
        let text = (out.out + &out.err).replace('\n', "");
        assert!(text.contains("Bl"), "{args}: {text:?}");
        assert!(
            !text.contains(|c: char| c.is_control() || c == '\u{202e}'),
            "{args}: {text:?}"
        );
    }
    let found = data(&rig, "search blue --json").await;
    assert_eq!(found["results"][0]["title"], BAD);
}
