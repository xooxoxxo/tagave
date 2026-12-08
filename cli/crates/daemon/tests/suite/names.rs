//! Playing, adding and looking up by loose name.

use serde_json::{Value, json};

use crate::fake::{album_hit, artist_hit, track_hit};
use crate::rig::{Rig, track, track_item};

/// Albums `a` (tracks 1 and 2) and `b` (3) by Ada.
async fn library() -> Rig {
    let rig = Rig::new(vec![
        track(1, "a", 1, 60_000),
        track(2, "a", 2, 60_000),
        track(3, "b", 1, 60_000),
    ])
    .await;
    {
        let mut world = rig.fake.world();
        world.albums = vec![
            album_hit("b", "Kind of Blue", "Ada", 2, 2),
            album_hit("a", "Almost Blue", "Ada", 2, 2),
        ];
        world.playlists = Some(vec![
            ("3-1".into(), "Été — Blue".into()),
            ("2".into(), "Work".into()),
        ]);
    }
    rig
}

/// The whole error, with its choices.
async fn error(rig: &Rig, cmd: &str, args: Value) -> Value {
    use tokio::io::AsyncWriteExt;
    let mut client = rig.client().await;
    let request = json!({ "v": 1, "id": 1, "cmd": cmd, "args": args });
    let line = format!("{request}\n");
    client.to.write_all(line.as_bytes()).await.unwrap();
    client.line().await.unwrap()["error"].clone()
}

fn titles(rows: &Value) -> Vec<&str> {
    let rows = rows.as_array().unwrap().iter();
    rows.map(|row| row["title"].as_str().unwrap()).collect()
}

/// The numbers of the tracks in the queue.
async fn queue(rig: &Rig) -> String {
    let queue = rig.ok("queue.list", json!({})).await;
    titles(&queue["items"]).join(" ").replace("Track ", "")
}

fn searches(rig: &Rig) -> Vec<String> {
    let mut searches = std::mem::take(&mut rig.fake.world().searches);
    searches.sort();
    searches
}

#[tokio::test(flavor = "multi_thread")]
async fn one_match_plays() {
    let rig = library().await;
    rig.fake.world().albums[0] = album_hit("b", "Kind of Blue", "Ada", 0, 0);
    let args = json!({ "kind": "album", "query": ["kind", "of", "blue"] });
    let found = rig.ok("resolve", args.clone()).await;
    let blue = json!({ "n": 1, "kind": "album", "id": "b", "title": "Kind of Blue",
        "sub": "Ada", "year": 1959 });
    assert_eq!(found, json!({ "play": blue, "choices": [] }));
    let played = rig.ok("play", args).await;
    assert_eq!(played["queued"]["tracks"], 1);
    assert_eq!(queue(&rig).await, "3");
    assert_eq!(searches(&rig), ["albums kind of blue"; 2]);
    // the other devices show where it came from
    crate::rig::until(|| rig.fake.world().presence.queue.is_some()).await;
    let context = rig.fake.world().presence.queue.clone().unwrap().context;
    let wanted = json!({ "kind": "album", "id": "b", "name": "Kind of Blue" });
    assert_eq!(context, wanted);
}

#[tokio::test(flavor = "multi_thread")]
async fn several_matches_ask_and_the_music_plays_on() {
    let rig = library().await;
    rig.ok("play", json!({ "item": track_item(2) })).await;
    let args = json!({ "kind": "album", "query": ["blue"] });
    let found = rig.ok("resolve", args.clone()).await;
    for cmd in ["play", "queue.add", "queue.next"] {
        let error = error(&rig, cmd, args.clone()).await;
        assert_eq!(error["code"], "ambiguous");
        assert_eq!(titles(&error["choices"]), ["Almost Blue", "Kind of Blue"]);
        assert_eq!(found, json!({ "play": null, "choices": error["choices"] }));
    }
    assert_eq!(queue(&rig).await, "2");
    assert!(rig.now().await.starts_with("0 playing"));
}

#[tokio::test(flavor = "multi_thread")]
async fn first_and_pick_do_not_ask() {
    let rig = library().await;
    for (how, wanted) in [
        (json!({ "first": true }), "1 2"),
        (json!({ "pick": 2 }), "3"),
        (json!({ "pick": 2, "first": true }), "3"),
    ] {
        let mut args = json!({ "kind": "album", "query": ["blue"] });
        args.as_object_mut()
            .unwrap()
            .extend(how.as_object().unwrap().clone());
        rig.ok("play", args).await;
        assert_eq!(queue(&rig).await, wanted, "{how}");
    }
    // the third, also when one would play without asking
    rig.fake.world().albums = vec![
        album_hit("x", "Blue", "Ada", 0, 0),
        album_hit("y", "Blue Train", "Ada", 1, 1),
        album_hit("a", "Blue Lines", "Ada", 2, 2),
    ];
    let third = json!({ "kind": "album", "query": ["blue"], "pick": 3 });
    rig.ok("play", third).await;
    assert_eq!(queue(&rig).await, "1 2");
    // no such row: nothing else is played in its place
    let fourth = json!({ "kind": "album", "query": ["blue"], "pick": 4 });
    let error = error(&rig, "play", fourth).await;
    assert_eq!(error["code"], "ambiguous");
    assert_eq!(error["choices"].as_array().unwrap().len(), 3);
    assert_eq!(queue(&rig).await, "1 2");
    let add = json!({ "kind": "album", "query": ["blue"], "pick": 3 });
    rig.ok("queue.add", add).await;
    assert_eq!(queue(&rig).await, "1 2 1 2");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_name_without_a_kind_looks_at_albums_artists_and_playlists() {
    let rig = library().await;
    rig.fake.world().artists = vec![artist_hit(Some("blue-id"), "Blue Man", 1)];
    let found = rig.ok("resolve", json!({ "query": ["blue"] })).await;
    let wanted = ["Blue Man", "Almost Blue", "Été — Blue", "Kind of Blue"];
    assert_eq!(found["play"]["title"], wanted[0]);
    assert_eq!(searches(&rig), ["albums blue", "artists blue"]);
    let found = rig.ok("search", json!({ "query": ["blue"] })).await;
    assert_eq!(titles(&found["results"]), wanted);
    assert_eq!(searches(&rig), ["all blue"]);
}

/// The server knows this artist by the name in the tags only.
#[tokio::test(flavor = "multi_thread")]
async fn a_tag_only_artist_plays_by_name() {
    let rig = library().await;
    rig.fake.world().artists = vec![artist_hit(None, "Ada", 0)];
    rig.fake.world().albums = vec![album_hit("b", "Ada", "Ada", 0, 0)];
    let found = rig.ok("resolve", json!({ "query": ["ada"] })).await;
    assert_eq!(found["play"]["kind"], "artist");
    assert_eq!(found["play"]["id"], Value::Null);
    // the fake has tracks only for `{ artist: "Ada" }`
    rig.ok("play", json!({ "query": ["ada"] })).await;
    assert_eq!(queue(&rig).await, "1 2 3");
}

#[tokio::test(flavor = "multi_thread")]
async fn playlists_match_without_accents_and_punctuation() {
    let rig = library().await;
    let playlist = |name: &str| json!({ "kind": "playlist", "query": [name] });
    for (name, wanted) in [("ete blue", "3 1"), ("ÉTÉ", "3 1"), ("work", "2")] {
        rig.ok("play", playlist(name)).await;
        assert_eq!(queue(&rig).await, wanted, "{name}");
    }
    // in the middle of the name, and a typo
    for name in ["blue", "wrok work"] {
        let error = error(&rig, "play", playlist(name)).await;
        assert_eq!(error["choices"].as_array().unwrap().len(), 1, "{name}");
    }
    assert_eq!(rig.code("play", playlist("jazz")).await, "not_found");
    assert!(searches(&rig).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn playlists_that_are_turned_off_do_not_stop_a_search() {
    let rig = library().await;
    rig.fake.world().playlists = None;
    for cmd in ["resolve", "search"] {
        rig.ok(cmd, json!({ "query": ["blue"] })).await;
    }
    let playlist = json!({ "kind": "playlist", "query": ["blue"] });
    assert_eq!(rig.code("play", playlist).await, "server");
}

#[tokio::test(flavor = "multi_thread")]
async fn what_is_not_found_says_so() {
    let rig = library().await;
    rig.fake.world().albums.clear();
    let args = json!({ "kind": "album", "query": ["zz", "top"] });
    for cmd in ["play", "queue.add", "resolve"] {
        let error = rig.call(cmd, args.clone()).await;
        let wanted = ("not_found".into(), "No match: zz top".into());
        assert_eq!(error, Err(wanted), "{cmd}");
    }
    assert_eq!(rig.ok("search", args).await, json!({ "results": [] }));
}

/// 24 albums by the artist, so others with the name in the title may be
/// missing from the answer.
#[tokio::test(flavor = "multi_thread")]
async fn a_title_that_may_not_be_the_only_one_asks() {
    let rig = library().await;
    let mut albums = vec![album_hit("a", "Ada Live", "Ada", 1, 1)];
    albums.extend((0..22).map(|n| album_hit("b", &format!("B{n}"), "Ada", 1, 6)));
    rig.fake.world().albums = albums.clone();
    let args = json!({ "kind": "album", "query": ["ada"] });
    let found = rig.ok("resolve", args.clone()).await;
    assert_eq!(found["play"]["title"], "Ada Live");
    albums.push(album_hit("b", "Z", "Ada", 1, 6));
    rig.fake.world().albums = albums;
    let found = rig.ok("resolve", args).await;
    assert_eq!(found["choices"][0]["title"], "Ada Live");
}

/// The same song on two albums.
#[tokio::test(flavor = "multi_thread")]
async fn tracks_that_look_the_same_name_their_album() {
    let rig = library().await;
    rig.fake.world().songs = vec![
        track_hit(1, "So What", "a", 0),
        track_hit(3, "So what", "b", 0),
        track_hit(2, "So What Now", "a", 1),
    ];
    let args = json!({ "kind": "track", "query": ["so", "what"] });
    let found = rig.ok("search", args.clone()).await;
    let subs: Vec<_> = (0..3).map(|n| &found["results"][n]["sub"]).collect();
    assert_eq!(subs, ["Ada · a", "Ada · b", "Ada"]);
    // a track brings the rest of its album
    let mut first = args;
    first["first"] = json!(true);
    rig.ok("play", first).await;
    assert_eq!(queue(&rig).await, "1 2");
}

/// The server ranks each track of an exact artist 1.
#[tokio::test(flavor = "multi_thread")]
async fn an_artist_s_name_plays_no_track() {
    let rig = library().await;
    let args = json!({ "kind": "track", "query": ["ada"] });
    rig.fake.world().songs = vec![track_hit(2, "Teardrop", "a", 1)];
    let found = rig.ok("resolve", args.clone()).await;
    assert_eq!(found["play"], Value::Null);
    assert_eq!(titles(&found["choices"]), ["Teardrop"]);
    // a full page, as for albums
    let mut songs = vec![track_hit(1, "Ada's Song", "a", 1)];
    songs.extend((0..22).map(|n| track_hit(2, &format!("T{n}"), "a", 1)));
    rig.fake.world().songs = songs.clone();
    let found = rig.ok("resolve", args.clone()).await;
    assert_eq!(found["play"]["title"], "Ada's Song");
    songs.push(track_hit(2, "Z", "a", 1));
    rig.fake.world().songs = songs;
    let found = rig.ok("resolve", args).await;
    assert_eq!(found["choices"][0]["title"], "Ada's Song");
}

#[tokio::test(flavor = "multi_thread")]
async fn copies_of_an_album_show_their_tracks() {
    let rig = library().await;
    let mut copy = album_hit("a", "Blue", "Ada", 0, 0);
    copy["trackCount"] = json!(12);
    let mut other_year = album_hit("c", "Blue", "Ada", 0, 0);
    other_year["year"] = json!(2001);
    rig.fake.world().albums = vec![copy, album_hit("b", "Blue", "Ada", 0, 0), other_year];
    let args = json!({ "kind": "album", "query": ["blue"] });
    let found = rig.ok("resolve", args).await;
    let choices = found["choices"].as_array().unwrap().iter();
    let mut subs: Vec<_> = choices.map(|row| row["sub"].as_str().unwrap()).collect();
    subs.sort();
    assert_eq!(subs, ["Ada", "Ada · 12 tracks", "Ada · 5 tracks"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn copies_without_an_artist_show_only_their_tracks() {
    let rig = library().await;
    let mut copy = album_hit("a", "Blue", "", 0, 0);
    copy["artist"] = Value::Null;
    rig.fake.world().albums = vec![copy, album_hit("b", "Blue", "", 0, 0)];
    let args = json!({ "kind": "album", "query": ["blue"] });
    let found = rig.ok("resolve", args).await;
    for n in 0..2 {
        assert_eq!(found["choices"][n]["sub"], "5 tracks");
    }
}

/// Nothing plays there, so a loose match does no harm.
#[tokio::test(flavor = "multi_thread")]
async fn a_search_for_one_character_lists_loose_matches() {
    let rig = library().await;
    rig.fake.world().playlists = Some(vec![("2".into(), "X mix".into())]);
    let found = rig.ok("search", json!({ "query": ["x"] })).await;
    assert_eq!(titles(&found["results"]), ["X mix"]);
    assert_eq!(
        rig.code("resolve", json!({ "query": ["x"] })).await,
        "not_found"
    );
}

/// The server does not search for those, so only playlists are left.
#[tokio::test(flavor = "multi_thread")]
async fn one_character_plays_only_a_playlist_of_that_name() {
    let rig = library().await;
    rig.fake.world().playlists = Some(vec![("2".into(), "4 am".into())]);
    let four = json!({ "query": ["4"] });
    assert_eq!(rig.code("play", four.clone()).await, "not_found");
    rig.ok("play", json!({ "kind": "playlist", "query": ["4"] }))
        .await;
    rig.fake.world().playlists = Some(vec![("3".into(), "4".into()), ("2".into(), "4 am".into())]);
    rig.ok("play", four).await;
    assert_eq!(queue(&rig).await, "3");
}
