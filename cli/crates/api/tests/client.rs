//! Every call against a local server, with the answers in `fixtures`.

mod fixtures;

use std::time::Duration;

use fixtures::{ALBUM, ARTIST, LIBRARY, TRACK, problem};
use serde_json::{Value, json};
use tagave_api::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use wiremock::matchers::{any, method, path};
use wiremock::{Mock, MockServer, Request, ResponseTemplate};

const TOKEN: &str = "tok-value.sig+/nature=";
const ACCESS_SECRET: &str = "access-secret-value";

fn creds() -> Creds {
    Creds {
        token: Some(Secret::new(TOKEN)),
        access: Some(("id.access".into(), Secret::new(ACCESS_SECRET))),
    }
}

fn client(server: &MockServer) -> Client {
    Client::new(server.uri().parse().unwrap(), creds())
}

/// A server that gives every request this answer.
async fn answering(answer: ResponseTemplate) -> MockServer {
    let server = MockServer::start().await;
    Mock::given(any()).respond_with(answer).mount(&server).await;
    server
}

fn ok(body: Value) -> ResponseTemplate {
    ResponseTemplate::new(200).set_body_json(body)
}

fn refusal(status: u16, detail: &str) -> ResponseTemplate {
    ResponseTemplate::new(status).set_body_json(problem(status, "Refused", detail))
}

/// Every 401 of the routes the CLI calls: permissions/guard.ts,
/// lib/playerAccess.ts, routes/core/{auth,terminals,betterAuth}.ts at 742ba956.
fn signed_out() -> ResponseTemplate {
    ResponseTemplate::new(401).set_body_json(problem(
        401,
        "Unauthorized",
        "Authentication required",
    ))
}

async fn only_request(server: &MockServer) -> Request {
    let mut seen = server.received_requests().await.unwrap();
    assert_eq!(seen.len(), 1);
    seen.remove(0)
}

fn header<'a>(request: &'a Request, name: &str) -> Option<&'a str> {
    request.headers.get(name).map(|v| v.to_str().unwrap())
}

fn item() -> QueueItem {
    QueueItem {
        id: TRACK.into(),
        origin: Origin::Context,
    }
}

fn write() -> QueueWrite {
    QueueWrite {
        items: vec![item()],
        context: None,
        index: 0,
        position_ms: 0,
        device_id: "desk-0001".into(),
        mode: WriteMode::Save,
        revision: Some(7),
    }
}

fn handoff() -> Handoff {
    Handoff {
        device_id: "kitchen-1".into(),
        items: vec![item()],
        context: None,
        index: 0,
        position_ms: 90_000,
    }
}

fn command(action: CommandAction) -> PlayerCommand {
    PlayerCommand {
        device_id: "kitchen-1".into(),
        action,
        from: Some("desk-0001".into()),
    }
}

#[tokio::test]
async fn sends_the_bearer_and_the_access_headers_and_no_cookie() {
    let server = answering(ok(fixtures::me()).insert_header("set-cookie", "a=b; Path=/")).await;
    let client = client(&server);
    assert_eq!(client.me().await.unwrap().display_name, "Ada");
    client.me().await.unwrap();
    for request in server.received_requests().await.unwrap() {
        assert_eq!(request.url.path(), "/api/v1/auth/me");
        assert_eq!(
            header(&request, "authorization"),
            Some(&*format!("Bearer {TOKEN}"))
        );
        assert_eq!(header(&request, "cf-access-client-id"), Some("id.access"));
        assert_eq!(
            header(&request, "cf-access-client-secret"),
            Some(ACCESS_SECRET)
        );
        assert_eq!(header(&request, "cookie"), None);
    }
}

#[tokio::test]
async fn without_credentials_sends_none() {
    let server = answering(ok(fixtures::version())).await;
    let client = Client::new(server.uri().parse().unwrap(), Creds::default());
    assert_eq!(client.version().await.unwrap(), "0.28.0");
    let request = only_request(&server).await;
    for name in [
        "authorization",
        "cf-access-client-id",
        "cf-access-client-secret",
    ] {
        assert_eq!(header(&request, name), None);
    }
}

#[tokio::test]
async fn a_user_and_password_in_the_address_never_replace_the_bearer() {
    let server = answering(ok(fixtures::me())).await;
    let mut base: Url = server.uri().parse().unwrap();
    base.set_username("ada").unwrap();
    base.set_password(Some("pw")).unwrap();
    base.set_path("/login");
    Client::new(base, creds()).me().await.unwrap();
    let request = only_request(&server).await;
    assert_eq!(request.url.path(), "/api/v1/auth/me");
    assert_eq!(request.headers.get_all("authorization").iter().count(), 1);
    assert_eq!(
        header(&request, "authorization"),
        Some(&*format!("Bearer {TOKEN}"))
    );
}

#[tokio::test]
async fn a_token_that_is_no_header_value_is_bad_credentials() {
    let creds = Creds {
        token: Some(Secret::new("a\nb")),
        access: None,
    };
    let server = answering(ok(fixtures::me())).await;
    let client = Client::new(server.uri().parse().unwrap(), creds);
    assert_eq!(client.me().await, Err(ApiError::BadCredentials));
}

#[tokio::test]
async fn an_access_login_redirect_is_access_login() {
    let to = "https://team.cloudflareaccess.com/cdn-cgi/access/login/music.example";
    let server = answering(
        ResponseTemplate::new(302)
            .insert_header("location", to)
            .set_body_raw("<html>", "text/html"),
    )
    .await;
    assert_eq!(client(&server).me().await, Err(ApiError::AccessLogin));
    // a name that only ends alike is another origin
    let server = answering(
        ResponseTemplate::new(302).insert_header("location", "https://evilcloudflareaccess.com/"),
    )
    .await;
    assert_eq!(client(&server).me().await, Err(ApiError::Redirect));
}

#[tokio::test]
async fn an_access_denial_is_not_a_signed_out_session() {
    for (status, name, value) in [
        (403, "cf-access-domain", "music.example"),
        (403, "location", "https://team.cloudflareaccess.com/"),
        (401, "cf-access-aud", "x"),
    ] {
        let server = answering(ResponseTemplate::new(status).insert_header(name, value)).await;
        assert_eq!(
            client(&server).me().await,
            Err(ApiError::AccessDenied),
            "{status} {name}"
        );
        assert_eq!(
            client(&server).sign_out_current().await,
            Err(ApiError::AccessDenied)
        );
    }
    let server = answering(refusal(403, "Not available")).await;
    assert_eq!(
        client(&server).me().await,
        Err(ApiError::Http(403, "Not available".into()))
    );
    let server = answering(signed_out()).await;
    assert_eq!(client(&server).me().await, Err(ApiError::Unauthorized));
}

#[tokio::test]
async fn another_origin_never_sees_a_request() {
    let other = answering(ok(json!({}))).await;
    for status in [301, 302, 303, 307, 308] {
        let server = answering(
            ResponseTemplate::new(status).insert_header("location", format!("{}/x", other.uri())),
        )
        .await;
        let c = client(&server);
        assert_eq!(c.me().await, Err(ApiError::Redirect));
        assert_eq!(c.put_queue(&write()).await, Err(ApiError::Redirect));
        assert_eq!(c.sign_out_current().await, Err(ApiError::Redirect));
        let stream = c.stream(TRACK, StreamFormat::Original, None).await;
        assert_eq!(stream.err(), Some(ApiError::Redirect));
        assert_eq!(
            c.artwork("/api/v1/images/album/x").await.err(),
            Some(ApiError::Redirect)
        );
        assert_eq!(c.events().await.err(), Some(ApiError::Redirect));
        let login = device_login(&c, "tagave on studio", |_| {}).await;
        assert_eq!(login.err(), Some(LoginError::Api(ApiError::Redirect)));
    }
    // a cover address on another origin is not asked for either
    let server = answering(ok(json!({}))).await;
    let cover = format!("{}/cover", other.uri());
    assert_eq!(
        client(&server).artwork(&cover).await.err(),
        Some(ApiError::Redirect)
    );
    assert!(other.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn a_plain_http_address_follows_no_redirect() {
    let server =
        answering(ResponseTemplate::new(302).insert_header("location", "/elsewhere")).await;
    assert_eq!(client(&server).me().await, Err(ApiError::Redirect));
    only_request(&server).await;
}

#[tokio::test]
async fn libraries_and_playlists() {
    let server = answering(ok(fixtures::libraries())).await;
    let libraries = client(&server).libraries().await.unwrap();
    assert_eq!((&*libraries[0].id, &*libraries[0].app), (LIBRARY, "music"));

    let server = answering(ok(json!({ "playlists": [fixtures::playlist_summary()] }))).await;
    assert_eq!(client(&server).playlists().await.unwrap()[0].name, "Late");

    let server = answering(ok(fixtures::playlist())).await;
    let list = client(&server).playlist("p1").await.unwrap();
    assert_eq!(list.summary.tracks, 2);
    assert_eq!(list.items[0].local_track_id.as_deref(), Some(TRACK));
    assert_eq!(list.items[1].local_track_id, None);
    assert_eq!(
        only_request(&server).await.url.path(),
        "/api/v1/me/playlists/p1"
    );

    // playlists turned off is also a 409; it is no queue conflict
    let server = answering(refusal(409, "Playlists are turned off.")).await;
    let off = ApiError::Http(409, "Playlists are turned off.".into());
    assert_eq!(client(&server).playlists().await, Err(off));
}

#[tokio::test]
async fn no_player_is_read_from_the_capabilities_and_from_a_404() {
    let server = answering(ok(fixtures::capabilities_no_player())).await;
    assert_eq!(
        client(&server).capabilities(LIBRARY).await,
        Err(ApiError::NoPlayer)
    );
    assert_eq!(
        only_request(&server).await.url.query(),
        Some(&*format!("libraryId={LIBRARY}"))
    );

    let server = answering(ok(fixtures::capabilities())).await;
    assert!(
        client(&server)
            .capabilities(LIBRARY)
            .await
            .unwrap()
            .player
            .reachable
    );

    let server = answering(refusal(404, "The player is not installed on this server")).await;
    let c = client(&server);
    assert_eq!(c.album_queue(ALBUM).await, Err(ApiError::NoPlayer));
    assert_eq!(c.handoff(&handoff()).await, Err(ApiError::NoPlayer));
    assert_eq!(
        c.command(&command(CommandAction::Play)).await,
        Err(ApiError::NoPlayer)
    );
}

#[tokio::test]
async fn search_rows_carry_their_ranks() {
    let server = answering(ok(fixtures::search())).await;
    let c = client(&server);
    let found = c.search(LIBRARY, "miles & davis", None).await.unwrap();
    assert_eq!((found.albums[0].rank, found.albums[0].title_rank), (1, 6));
    assert_eq!(found.artists[0].id.as_deref(), Some(ARTIST));
    assert_eq!(
        (&found.artists[1].id, &*found.artists[1].name),
        (&None, "Miles Davis Tribute")
    );
    assert_eq!(found.tracks[0].title, None);
    c.search(LIBRARY, "x", Some(SearchKind::Artists))
        .await
        .unwrap();
    let seen = server.received_requests().await.unwrap();
    assert_eq!(
        seen[0].url.path(),
        format!("/api/v1/libraries/{LIBRARY}/search")
    );
    assert_eq!(seen[0].url.query(), Some("q=miles+%26+davis"));
    assert_eq!(seen[1].url.query(), Some("q=x&kind=artists"));
}

#[tokio::test]
async fn album_and_artist_queues() {
    let server = answering(ok(fixtures::album_queue())).await;
    let album = client(&server).album_queue(ALBUM).await.unwrap();
    assert_eq!((album.total_matching_albums, album.truncated), (1, false));
    let expected: QueueTrack = serde_json::from_value(fixtures::queue_track()).unwrap();
    assert_eq!(album.tracks, [expected]);

    let body = json!({ "tracks": [fixtures::queue_track()], "totalMatchingAlbums": 40, "truncated": true });
    let server = answering(ok(body)).await;
    let c = client(&server);
    let artist = c
        .artist_queue(LIBRARY, &ArtistRef::Id(ARTIST.into()), false)
        .await
        .unwrap();
    assert_eq!(
        (
            artist.tracks.len(),
            artist.total_matching_albums,
            artist.truncated
        ),
        (1, 40, true)
    );
    c.artist_queue(
        LIBRARY,
        &ArtistRef::Name("Miles Davis Tribute".into()),
        true,
    )
    .await
    .unwrap();
    let seen = server.received_requests().await.unwrap();
    assert_eq!(
        seen[0].url.path(),
        format!("/api/v1/libraries/{LIBRARY}/albums/queue")
    );
    let by_id = json!({ "query": { "artistId": ARTIST }, "mode": "order", "maxTracks": 300 });
    assert_eq!(seen[0].body_json::<Value>().unwrap(), by_id);
    let by_name = json!({ "query": { "artist": "Miles Davis Tribute" }, "mode": "shuffle", "maxTracks": 300 });
    assert_eq!(seen[1].body_json::<Value>().unwrap(), by_name);
}

#[tokio::test]
async fn tracks_and_dj_tracks_are_asked_for_in_the_servers_batches() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/v1/player/tracks"))
        .respond_with(ok(json!({ "tracks": [fixtures::queue_track()] })))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/api/v1/me/dj/tracks"))
        .respond_with(ok(json!([fixtures::dj_track(TRACK)])))
        .mount(&server)
        .await;
    let c = client(&server);
    assert!(c.tracks(&[]).await.unwrap().is_empty());
    assert!(c.dj_tracks(&[]).await.unwrap().is_empty());
    assert!(server.received_requests().await.unwrap().is_empty());

    let ids = vec![TRACK.to_string(); 2001];
    assert_eq!(c.tracks(&ids).await.unwrap().len(), 2);
    let dj = c.dj_tracks(&ids[..51]).await.unwrap();
    assert_eq!(
        (dj.len(), dj[0].lufs_integrated, dj[0].true_peak_dbtp),
        (2, Some(-14.2), Some(-0.5))
    );
    let seen = server.received_requests().await.unwrap();
    assert_eq!(
        seen[0].body_json::<Value>().unwrap()["ids"]
            .as_array()
            .unwrap()
            .len(),
        2000
    );
    assert_eq!(
        seen[1].body_json::<Value>().unwrap(),
        json!({ "ids": [TRACK] })
    );
    let (_, asked) = seen[2].url.query_pairs().next().unwrap();
    assert_eq!(asked.split(',').count(), 50);
}

#[tokio::test]
async fn reads_writes_and_clears_the_queue() {
    let server = answering(ok(fixtures::queue())).await;
    let queue = client(&server).queue().await.unwrap();
    assert_eq!(
        (queue.index, queue.position_ms, queue.revision),
        (0, 90_000, 7)
    );
    assert_eq!(queue.items[0].origin, Origin::Context);
    assert_eq!(queue.items[0].track.track.title, "So What");
    assert_eq!(queue.context.unwrap().kind, ContextKind::Album);

    let server = answering(ok(fixtures::queue_empty())).await;
    assert_eq!(client(&server).queue().await.unwrap().index, -1);

    let server = answering(ok(
        json!({ "updatedAt": "2026-12-06T10:00:00.000Z", "revision": 8 }),
    ))
    .await;
    assert_eq!(
        client(&server).put_queue(&write()).await,
        Ok(QueueWritten { revision: 8 })
    );
    let request = only_request(&server).await;
    assert_eq!(
        (request.method.as_str(), request.url.path()),
        ("PUT", "/api/v1/me/player/queue")
    );
    let body = json!({ "items": [{ "id": TRACK, "origin": "context" }], "context": null, "index": 0,
        "positionMs": 0, "deviceId": "desk-0001", "mode": "save", "revision": 7 });
    assert_eq!(request.body_json::<Value>().unwrap(), body);

    let server = answering(refusal(409, "The queue changed on another device.")).await;
    assert_eq!(
        client(&server).put_queue(&write()).await,
        Err(ApiError::Conflict)
    );

    let server = answering(ok(json!({ "ok": true }))).await;
    client(&server).clear_queue(7, "desk-0001").await.unwrap();
    let sent = only_request(&server).await;
    assert_eq!(sent.method.as_str(), "DELETE");
    assert_eq!(sent.url.path(), "/api/v1/me/player/queue/at/7/desk-0001");
}

#[tokio::test]
async fn heartbeat_and_leave() {
    let server = answering(ok(json!({ "ok": true }))).await;
    let c = client(&server);
    let state = DeviceState {
        device_id: "desk-0001".into(),
        name: "tagave on studio".into(),
        track: None,
        index: -1,
        position_ms: 0,
        playing: false,
        blocked: false,
        volume: 70,
        hidden: false,
        casting: None,
        kind: DeviceKind::Terminal,
    };
    c.heartbeat(&state).await.unwrap();
    c.leave("desk-0001").await.unwrap();
    let seen = server.received_requests().await.unwrap();
    assert_eq!(
        (seen[0].method.as_str(), seen[0].url.path()),
        ("PUT", "/api/v1/me/player/device")
    );
    let body = json!({ "deviceId": "desk-0001", "name": "tagave on studio", "track": null, "index": -1,
        "positionMs": 0, "playing": false, "blocked": false, "volume": 0.7, "hidden": false, "casting": null,
        "kind": "terminal" });
    assert_eq!(seen[0].body_json::<Value>().unwrap(), body);
    assert_eq!(seen[1].method.as_str(), "DELETE");
    assert_eq!(seen[1].url.path(), "/api/v1/me/player/device/desk-0001");
}

#[tokio::test]
async fn commands_go_out_in_the_servers_units() {
    let server = answering(ok(json!({ "ok": true }))).await;
    let c = client(&server);
    let cases = [
        (CommandAction::Pause, json!({ "action": "pause" })),
        (
            CommandAction::Seek {
                position_ms: 90_000,
            },
            json!({ "action": "seek", "value": 90.0 }),
        ),
        (
            CommandAction::Volume(70),
            json!({ "action": "volume", "value": 0.7 }),
        ),
        (
            CommandAction::Index(3),
            json!({ "action": "index", "index": 3 }),
        ),
        (
            CommandAction::Transfer {
                index: 2,
                position_ms: 1500,
            },
            json!({ "action": "transfer", "index": 2, "value": 1.5 }),
        ),
    ];
    for (action, _) in &cases {
        c.command(&command(*action)).await.unwrap();
    }
    let seen = server.received_requests().await.unwrap();
    assert_eq!(seen.len(), cases.len());
    for (request, (_, mut body)) in seen.iter().zip(cases) {
        body["deviceId"] = json!("kitchen-1");
        body["from"] = json!("desk-0001");
        assert_eq!(request.body_json::<Value>().unwrap(), body);
    }
    let server = answering(refusal(404, "That device is not online")).await;
    let offline = client(&server).command(&command(CommandAction::Play)).await;
    assert_eq!(offline, Err(ApiError::DeviceOffline));
}

#[tokio::test]
async fn a_handoff_tells_its_refusals_apart() {
    let server = answering(ok(json!({ "revision": 9 }))).await;
    assert_eq!(client(&server).handoff(&handoff()).await, Ok(9));
    let request = only_request(&server).await;
    assert_eq!(request.url.path(), "/api/v1/me/player/handoff");
    let body = json!({ "deviceId": "kitchen-1", "items": [{ "id": TRACK, "origin": "context" }],
        "context": null, "index": 0, "positionMs": 90000 });
    assert_eq!(request.body_json::<Value>().unwrap(), body);

    let none = "items: none of these tracks is in the library";
    for (status, detail, expected) in [
        (404, "That device is not online", ApiError::DeviceOffline),
        (400, none, ApiError::NotInLibrary),
        (
            400,
            "index: Too small",
            ApiError::Http(400, "index: Too small".into()),
        ),
        (502, "No answer", ApiError::PlayerServer("No answer".into())),
    ] {
        let server = answering(refusal(status, detail)).await;
        assert_eq!(client(&server).handoff(&handoff()).await, Err(expected));
    }
    // a proxy's own 502: tagave is down, not its player server
    let server = answering(ResponseTemplate::new(502).set_body_raw("<html>", "text/html")).await;
    let down = client(&server).handoff(&handoff()).await;
    assert_eq!(down, Err(ApiError::Http(502, String::new())));
}

#[tokio::test]
async fn streams_by_range_or_transcoded() {
    let server = answering(ResponseTemplate::new(206).set_body_raw("abc", "audio/flac")).await;
    let c = client(&server);
    let audio = c
        .stream(TRACK, StreamFormat::Original, Some((5, Some(9))))
        .await
        .unwrap();
    assert_eq!(audio.text().await.unwrap(), "abc");
    c.stream(TRACK, StreamFormat::Original, Some((5, None)))
        .await
        .unwrap();
    c.stream(TRACK, StreamFormat::Opus { max_kbps: 320 }, Some((5, None)))
        .await
        .unwrap();
    c.artwork("/api/v1/images/album/x?size=2").await.unwrap();
    let seen = server.received_requests().await.unwrap();
    assert_eq!(seen[0].url.path(), format!("/api/v1/player/stream/{TRACK}"));
    assert_eq!(seen[0].url.query(), Some("format=original"));
    assert_eq!(header(&seen[0], "range"), Some("bytes=5-9"));
    assert_eq!(header(&seen[1], "range"), Some("bytes=5-"));
    assert_eq!(seen[2].url.query(), Some("format=opus&maxBitRate=320"));
    assert_eq!(header(&seen[2], "range"), None);
    assert_eq!(seen[3].url.query(), Some("size=2"));
    assert_eq!(
        header(&seen[3], "authorization"),
        Some(&*format!("Bearer {TOKEN}"))
    );
}

#[tokio::test]
async fn reports_a_play() {
    let server =
        answering(ResponseTemplate::new(202).set_body_json(json!({ "recorded": true }))).await;
    let event = PlayEvent {
        kind: PlayEventKind::NowPlaying,
        local_track_id: TRACK.into(),
        queue_id: ALBUM.into(),
        played_ms: 0,
        position_ms: 0,
        at: None,
    };
    client(&server).play_event(&event).await.unwrap();
    let body = json!({ "kind": "now_playing", "localTrackId": TRACK, "queueId": ALBUM, "playedMs": 0, "positionMs": 0 });
    assert_eq!(
        only_request(&server).await.body_json::<Value>().unwrap(),
        body
    );
}

#[tokio::test]
async fn signing_out() {
    let failed = ApiError::Http(500, "An unexpected error occurred".into());
    for (answer, expected) in [
        (ok(json!({ "ok": true })), Ok(())),
        (signed_out(), Ok(())),
        // its session went between the check and the delete
        (refusal(404, "No such terminal"), Ok(())),
        (refusal(500, "An unexpected error occurred"), Err(failed)),
        (
            ResponseTemplate::new(404),
            Err(ApiError::Http(404, String::new())),
        ),
        // a proxy's own sign-in says nothing about the terminal
        (
            ResponseTemplate::new(401).insert_header("www-authenticate", "Basic realm=\"x\""),
            Err(ApiError::Http(401, String::new())),
        ),
    ] {
        let server = answering(answer).await;
        assert_eq!(client(&server).sign_out_current().await, expected);
        let request = only_request(&server).await;
        assert_eq!(request.method.as_str(), "DELETE");
        assert_eq!(request.url.path(), "/api/v1/me/terminals/current");
    }
}

#[tokio::test]
async fn error_text_holds_no_secret_and_no_control_characters() {
    for secret in [TOKEN, ACCESS_SECRET] {
        let server = answering(refusal(400, &format!("bad header {secret}"))).await;
        let err = client(&server).me().await.unwrap_err();
        assert_eq!(err, ApiError::Http(400, String::new()));
    }
    let server = answering(ResponseTemplate::new(400).set_body_string("raw tok")).await;
    assert_eq!(
        client(&server).me().await,
        Err(ApiError::Http(400, String::new()))
    );
    let server = answering(refusal(400, "a\u{1b}[2Jb\nc")).await;
    assert_eq!(
        client(&server).me().await,
        Err(ApiError::Http(400, "a[2Jbc".into()))
    );
    // these turn the line around
    let turned = "a\u{61c}\u{200e}\u{200f}\u{202a}\u{202e}b\u{2066}\u{2069}c";
    let server = answering(refusal(400, turned)).await;
    assert_eq!(
        client(&server).me().await,
        Err(ApiError::Http(400, "abc".into()))
    );
    // an answer of the wrong shape is not quoted
    let server = answering(ok(json!({ "user": "leaked-value" }))).await;
    let err = client(&server).me().await.unwrap_err();
    assert!(
        matches!(&err, ApiError::Http(200, text) if !text.is_empty()),
        "{err:?}"
    );
    assert!(!format!("{err:?} {err}").contains("leaked-value"));
    let shown = format!("{:?} {:?}", creds(), client(&server));
    assert!(!shown.contains(TOKEN) && !shown.contains(ACCESS_SECRET));
}

#[tokio::test]
async fn a_web_page_is_not_an_answer() {
    let server = answering(ResponseTemplate::new(200).set_body_raw("<html>", "text/html")).await;
    let page = ApiError::Http(200, "a web page, not tagave's answer".into());
    let audio = client(&server)
        .stream(TRACK, StreamFormat::Original, None)
        .await;
    assert_eq!(audio.err(), Some(page.clone()));
    assert_eq!(client(&server).clear_queue(7, "desk-0001").await, Err(page));
}

#[tokio::test]
async fn a_refused_connection_is_net_without_the_address() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let c = Client::new(format!("http://127.0.0.1:{port}").parse().unwrap(), creds());
    let err = c.search(LIBRARY, "private words", None).await.unwrap_err();
    assert!(
        matches!(&err, ApiError::Connect(text) if text.contains("refused") && !text.contains("private")),
        "{err:?}"
    );
}

/// Connected for real; then the paused clock jumps to whichever limit is next.
#[tokio::test]
async fn a_silent_server_is_not_waited_for_forever() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base: Url = format!("http://{}", listener.local_addr().unwrap())
        .parse()
        .unwrap();
    for call in ["me", "stream", "events"] {
        let c = Client::new(base.clone(), creds());
        let answer = tokio::spawn(async move {
            match call {
                "me" => c.me().await.err(),
                "stream" => c.stream(TRACK, StreamFormat::Original, None).await.err(),
                _ => c.events().await.err(),
            }
        });
        let (mut socket, _) = listener.accept().await.unwrap();
        assert!(socket.read(&mut [0; 4096]).await.unwrap() > 0);
        tokio::time::pause();
        let answer = tokio::time::timeout(Duration::from_secs(600), answer).await;
        tokio::time::resume();
        let answer = answer.unwrap_or_else(|_| panic!("{call} waits forever"));
        assert_eq!(answer.unwrap(), Some(ApiError::Net("timed out".into())));
    }
}

/// Ten chunks 50 s apart: longer than any limit on a whole request.
#[tokio::test]
async fn a_long_stream_is_not_cut() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let c = Client::new(
        format!("http://{}", listener.local_addr().unwrap())
            .parse()
            .unwrap(),
        creds(),
    );
    let mut open = tokio::spawn(async move { c.stream(TRACK, StreamFormat::Original, None).await });
    let (mut socket, _) = tokio::select! {
        accepted = listener.accept() => accepted.unwrap(),
        early = &mut open => panic!("no request was sent: {early:?}"),
    };
    let mut request = [0; 4096];
    assert!(socket.read(&mut request).await.unwrap() > 0);
    socket
        .write_all(b"HTTP/1.1 200 OK\r\ncontent-type: audio/flac\r\ncontent-length: 10\r\n\r\n")
        .await
        .unwrap();
    let mut audio = open.await.unwrap().unwrap();
    for _ in 0..10 {
        socket.write_all(b"x").await.unwrap();
        assert_eq!(audio.chunk().await.unwrap().unwrap().as_ref(), b"x");
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(50)).await;
        tokio::time::resume();
    }
}

/// Runs in a child process of the test below, where the proxy variables are set.
#[tokio::test]
#[ignore = "started by the proxy test"]
async fn proxy_child() {
    let Ok(base) = std::env::var("TAGAVE_TEST_BASE") else {
        return;
    };
    let answer = Client::new(base.parse().unwrap(), creds())
        .sign_out_current()
        .await;
    println!("answer: {answer:?}");
}

/// The variables are set on a child process: changing this one's is unsafe
/// while other tests run.
#[tokio::test]
async fn a_proxy_is_used_for_https_only() {
    let server = answering(refusal(500, "reached tagave")).await;
    let proxy = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_url = format!("http://{}", proxy.local_addr().unwrap());
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let log = seen.clone();
    tokio::spawn(async move {
        loop {
            let (mut socket, _) = proxy.accept().await.unwrap();
            let mut request = vec![0; 4096];
            let n = socket.read(&mut request).await.unwrap_or(0);
            log.lock()
                .unwrap()
                .push(String::from_utf8_lossy(&request[..n]).into_owned());
            let _ = socket
                .write_all(b"HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n")
                .await;
        }
    });
    let run = async |base: String| {
        let mut child = std::process::Command::new(std::env::current_exe().unwrap());
        child
            .args(["proxy_child", "--exact", "--ignored", "--nocapture"])
            .env("TAGAVE_TEST_BASE", base);
        for name in [
            "http_proxy",
            "https_proxy",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "all_proxy",
        ] {
            child.env(name, &proxy_url);
        }
        child.env_remove("NO_PROXY").env_remove("no_proxy");
        let out = tokio::task::spawn_blocking(move || child.output().unwrap())
            .await
            .unwrap();
        String::from_utf8(out.stdout).unwrap()
    };

    let out = run(server.uri()).await;
    assert_eq!(*seen.lock().unwrap(), [""; 0]);
    assert!(out.contains("reached tagave"), "{out}");
    only_request(&server).await;

    // the variables do reach the child: https goes through, with nothing readable
    run("https://music.example".into()).await;
    let seen = seen.lock().unwrap();
    assert!(
        seen[0].starts_with("CONNECT music.example:443 "),
        "{seen:?}"
    );
    assert!(
        seen.iter()
            .all(|s| !s.contains(TOKEN) && !s.contains(ACCESS_SECRET))
    );
}

/// What proxies answer with; tagave's own is in `signing_out`.
#[tokio::test]
async fn only_tagaves_own_401_means_signed_out() {
    let proxies = [
        ResponseTemplate::new(401),
        ResponseTemplate::new(401).set_body_raw("<html>", "text/html"),
        ResponseTemplate::new(401)
            .set_body_json(json!({ "status": "KO", "message": "Authentication required" })),
        ResponseTemplate::new(401).set_body_json(json!({ "title": "Unauthorized", "status": 401 })),
        ResponseTemplate::new(401)
            .set_body_json(json!({ "title": "Unauthorized", "detail": "Authentication required" })),
    ];
    for (i, answer) in proxies.into_iter().enumerate() {
        let server = answering(answer).await;
        let out = client(&server).sign_out_current().await;
        assert!(matches!(out, Err(ApiError::Http(401, _))), "{i}: {out:?}");
        assert!(
            matches!(client(&server).me().await, Err(ApiError::Http(401, _))),
            "{i}"
        );
    }
}

#[tokio::test]
async fn only_an_offline_device_is_offline() {
    let gone = "Route POST:/api/v1/me/player/handoff not found";
    for (answer, text) in [(refusal(404, gone), gone), (ResponseTemplate::new(404), "")] {
        let server = answering(answer).await;
        let expected = ApiError::Http(404, text.into());
        assert_eq!(
            client(&server).handoff(&handoff()).await,
            Err(expected.clone())
        );
        assert_eq!(
            client(&server).command(&command(CommandAction::Play)).await,
            Err(expected)
        );
    }
}
