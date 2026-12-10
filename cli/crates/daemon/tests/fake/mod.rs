//! A tagave server in this process, with tagave's routes and bodies (copied
//! by hand from feat/cli-server 742ba956). The devices and the queue are in
//! `presence`.

pub mod presence;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tokio::task::JoinHandle;

use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, FromRequest, Path, Query, Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use serde_json::{Value, json};

pub const LIBRARY: &str = "0199a000-0000-7000-8000-0000000000c1";
pub const TOKEN: &str = "tok.sig";

/// A track's id.
pub fn track_id(n: u32) -> String {
    format!("0199a000-0000-7000-8000-{n:012}")
}

/// axum's own needs a serde_json feature that deny.toml bans.
pub struct Json<T>(T);

impl<T: serde::Serialize> IntoResponse for Json<T> {
    fn into_response(self) -> Response {
        let body = serde_json::to_vec(&self.0).unwrap();
        ([("content-type", "application/json")], body).into_response()
    }
}

impl<S: Send + Sync> FromRequest<S> for Json<Value> {
    type Rejection = Response;

    async fn from_request(request: Request, state: &S) -> Result<Self, Response> {
        let body = Bytes::from_request(request, state).await;
        let body = body.map_err(IntoResponse::into_response)?;
        let bad = |_| StatusCode::BAD_REQUEST.into_response();
        serde_json::from_slice(&body).map(Self).map_err(bad)
    }
}

#[derive(Clone)]
pub struct Track {
    pub n: u32,
    pub album: String,
    pub track_no: u32,
    pub codec: String,
    pub available: bool,
    pub duration_ms: u64,
    /// The original file.
    pub file: Vec<u8>,
    pub etag: String,
    /// LUFS and true peak, when the DJ module has measured it.
    pub measured: Option<(f64, Option<f64>)>,
}

impl Track {
    fn json(&self, world: &World) -> Value {
        json!({ "localTrackId": track_id(self.n), "discNo": 1, "trackNo": self.track_no,
            "title": format!("Track {}", self.n), "artist": "Ada", "album": self.album, "albumArtist": "Ada",
            "durationMs": self.duration_ms, "container": "wav", "codec": self.codec, "lossless": true,
            "mime": "audio/wav", "available": self.available,
            "reason": if self.available { Value::Null } else { json!("offline") },
            "albumId": self.album, "coverUrl": world.cover_of(&self.album), "artists": [], "year": 1959 })
    }
}

/// What an album's cover is answered with.
#[derive(Clone)]
pub struct Cover {
    /// 0 is no answer at all.
    pub status: u16,
    pub mime: &'static str,
    pub body: Vec<u8>,
}

/// How the next audio answers behave.
#[derive(Clone, Copy, Default)]
pub struct Trouble {
    /// The body breaks off after this many bytes.
    pub cut_after: Option<usize>,
    /// The body goes quiet after this many bytes.
    pub quiet_after: Option<usize>,
    /// Ranges are ignored.
    pub no_ranges: bool,
}

#[derive(Default)]
pub struct World {
    pub presence: presence::Presence,
    pub tracks: Vec<Track>,
    /// By album.
    pub covers: HashMap<String, Cover>,
    /// In place of every album's own.
    pub cover_url: Option<String>,
    /// What every search finds, as the server sends it, best first.
    pub albums: Vec<Value>,
    pub artists: Vec<Value>,
    pub songs: Vec<Value>,
    /// `kind query` of each search.
    pub searches: Vec<String>,
    /// Id and name; `None` is tagave with its playlists turned off.
    pub playlists: Option<Vec<(String, String)>>,
    pub opus: Vec<u8>,
    /// Transcodes that come before `opus`, one per request.
    pub opus_first: Vec<Vec<u8>>,
    /// Every transcode breaks off after this many bytes.
    pub opus_cut: Option<usize>,
    /// Audio answers open now.
    pub streaming: usize,
    /// Since when a third one waits.
    crowded: Option<Instant>,
    /// One was asked for while two were open, and neither closed.
    pub over: bool,
    /// Requests for one byte, to see which file it is.
    pub versions: usize,
    /// They get this status; 0 is no answer at all.
    pub versions_status: Option<u16>,
    /// They get the whole file, without a length, as a proxy may send it.
    pub versions_whole: bool,
    /// Events are kept and wait for their answer.
    pub events_held: bool,
    /// Each call gets a connection of its own.
    pub no_keep_alive: bool,
    /// An event is kept, and its connection closed without an answer.
    pub events_unanswered: bool,
    /// The `at` of each event.
    pub event_at: Vec<Value>,
    pub signed_out: bool,
    /// The body of each request for a sign-in code.
    pub codes: Vec<Value>,
    /// The errors that polls for a token get first.
    pub polls: Vec<&'static str>,
    /// Asking for a code gets a redirect.
    pub redirects: bool,
    /// The Access client id and secret of the last such request.
    pub access: Option<(String, String)>,
    /// Terminals that signed themselves out, and the status they get.
    pub sign_outs: usize,
    pub sign_out_status: Option<u16>,
    /// A bearer the server takes besides `TOKEN`: an earlier sign-in.
    pub earlier_token: Option<&'static str>,
    /// The bearer of each request to sign a terminal out, known or not.
    pub ended: Vec<String>,
    /// `/auth/me` gets a 500.
    pub nameless: bool,
    /// Every call gets a proxy's 401.
    pub proxy_401: bool,
    pub no_player: bool,
    /// After this many audio requests, the rest get this status.
    pub audio_status: Option<(usize, u16)>,
    /// Requests for the last bytes of a file, where the decoder looks for
    /// tags. They are not in `audio`, and have no trouble.
    pub tails: usize,
    /// Takes the place of its namesake after the next of those.
    pub swap: Option<Track>,
    /// One per audio answer, in turn.
    pub trouble: Vec<Trouble>,
    /// Holds back the answer for these albums until it is emptied.
    pub slow_albums: Vec<String>,
    /// `kind track` as in `now_playing 1`.
    pub events: Vec<String>,
    pub played_ms: Vec<u64>,
    /// `query|range` of each audio request, and its client port.
    pub audio: Vec<(String, u16)>,
    pub calls: Vec<(String, u16)>,
}

impl World {
    fn cover_of(&self, album: &str) -> Option<String> {
        let url = || format!("/api/v1/images/album/{album}");
        let own = self.covers.contains_key(album).then(url);
        self.cover_url.clone().or(own)
    }
}

/// An open audio answer.
struct Open(Fake);

impl Drop for Open {
    fn drop(&mut self) {
        let mut world = self.0.world();
        world.streaming -= 1;
        world.crowded = None;
    }
}

impl Open {
    /// A closed connection is noticed a moment later, so a third stream first
    /// waits for one to go.
    async fn new(fake: &Fake) -> Self {
        loop {
            {
                let mut world = fake.world();
                // a client that gives up and asks again does not start over
                let since = *world.crowded.get_or_insert_with(Instant::now);
                world.over |= world.streaming >= 2 && since.elapsed() > Duration::from_secs(2);
                if world.streaming < 2 || world.over {
                    world.crowded = None;
                    world.streaming += 1;
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        Self(fake.clone())
    }
}

#[derive(Clone, Default)]
pub struct Fake(Arc<Mutex<World>>);

impl Fake {
    pub fn world(&self) -> MutexGuard<'_, World> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Starts serving; returns the address.
    pub async fn serve(&self) -> String {
        let (address, _) = self.serve_on("127.0.0.1:0").await;
        format!("http://{address}/")
    }

    /// Aborting the handle closes the port.
    pub async fn serve_on(&self, address: &str) -> (SocketAddr, JoinHandle<()>) {
        let api = Router::new()
            .route("/auth/me", get(me))
            .route("/me/terminals/current", delete(sign_out))
            .route("/libraries", get(libraries))
            .route("/capabilities", get(capabilities))
            .route("/player/albums/{id}/queue", get(album))
            .route("/libraries/{id}/albums/queue", post(artist))
            .route("/player/tracks", post(tracks))
            .route("/libraries/{id}/search", get(search))
            .route("/me/playlists", get(playlists))
            .route("/me/playlists/{id}", get(playlist))
            .route("/player/stream/{id}", get(stream))
            .route("/images/album/{id}", get(cover))
            .route("/player/events", post(events))
            .route("/me/dj/tracks", get(dj))
            .route("/me/player/device", put(presence::heartbeat))
            .route("/me/player/device/{id}", delete(presence::leave))
            .route("/me/player/events", get(presence::events))
            .route("/me/player/command", post(presence::command))
            .route("/me/player/handoff", post(presence::handoff))
            .route(
                "/me/player/queue",
                get(presence::read_queue).put(presence::write_queue),
            )
            .route(
                "/me/player/queue/at/{revision}/{device}",
                delete(presence::delete_queue),
            )
            .layer(middleware::from_fn_with_state(self.clone(), gate))
            .with_state(self.clone());
        let sign_in = Router::new()
            .route("/code", post(device_code))
            .route("/token", post(device_token))
            .with_state(self.clone());
        let app = Router::new()
            .nest("/api/v1", api)
            .nest("/api/auth/device", sign_in);
        let fake = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(5)).await;
                fake.world().presence.tell_due();
            }
        });
        let listener = tokio::net::TcpListener::bind(address).await.unwrap();
        let address = listener.local_addr().unwrap();
        let serving = tokio::spawn(async move {
            let app = app.into_make_service_with_connect_info::<SocketAddr>();
            axum::serve(listener, app).await.unwrap();
        });
        (address, serving)
    }
}

/// `Date.toISOString`, for a time in 2026 or later.
fn iso(ms: i64) -> String {
    let (mut days, ms) = (ms / 86_400_000, ms % 86_400_000);
    let mut year = 1970;
    let leap = |year: i64| i64::from(year % 4 == 0 && (year % 100 != 0 || year % 400 == 0));
    while days >= 365 + leap(year) {
        days -= 365 + leap(year);
        year += 1;
    }
    let lengths = [31, 28 + leap(year), 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    let mut month = 0;
    while days >= lengths[month] {
        days -= lengths[month];
        month += 1;
    }
    let (h, m, s) = (ms / 3_600_000, ms / 60_000 % 60, ms / 1000 % 60);
    format!(
        "{year:04}-{:02}-{:02}T{h:02}:{m:02}:{s:02}.{:03}Z",
        month + 1,
        days + 1,
        ms % 1000
    )
}

/// A `Date` header: whole seconds.
fn http_date(ms: i64) -> String {
    let iso = iso(ms);
    let day = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"][(ms / 86_400_000 % 7) as usize];
    let months = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let month = months[iso[5..7].parse::<usize>().unwrap() - 1];
    let (year, date, time) = (&iso[..4], &iso[8..10], &iso[11..19]);
    format!("{day}, {date} {month} {year} {time} GMT")
}

/// middleware/errorHandler.ts, `ApiError.toJSON`.
fn problem(status: u16, title: &str, detail: &str) -> Response {
    let body = json!({ "title": title, "status": status, "detail": detail });
    (StatusCode::from_u16(status).unwrap(), Json(body)).into_response()
}

async fn gate(
    State(fake): State<Fake>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
    next: Next,
) -> Response {
    {
        let mut world = fake.world();
        let path = request.uri().path().to_owned();
        if path.ends_with("/me/player/events") {
            world.presence.opened.push(Instant::now());
        }
        if path.ends_with("/me/terminals/current") {
            let bearer = request.headers().get("authorization");
            let bearer = bearer.and_then(|value| value.to_str().ok());
            world.ended.push(bearer.unwrap_or_default().to_owned());
        }
        if !path.contains("/player/stream/") {
            world.calls.push((path, peer.port()));
        }
        if let Some((_, route)) = request.uri().path().split_once("/me/player/") {
            let tried = (format!("{} {route}", request.method()), Instant::now());
            world.presence.tried.push(tried);
        }
        if let Some(status) = world.presence.proxy {
            return presence::away(status);
        }
        if world.presence.away {
            drop(world);
            std::panic::resume_unwind(Box::new("no answer"));
        }
        if world.proxy_401 {
            return (StatusCode::UNAUTHORIZED, "<html>Who are you?</html>").into_response();
        }
        let bearer = request.headers().get("authorization");
        let known = bearer.is_some_and(|value| {
            let earlier = world.earlier_token.map(|token| format!("Bearer {token}"));
            value == &format!("Bearer {TOKEN}") || earlier.is_some_and(|earlier| value == &earlier)
        });
        if world.signed_out || !known {
            return problem(401, "Unauthorized", "Authentication required");
        }
    }
    let mut response = next.run(request).await;
    if fake.world().no_keep_alive {
        let close = axum::http::HeaderValue::from_static("close");
        response.headers_mut().insert("connection", close);
    }
    response
}

async fn me(State(fake): State<Fake>) -> Response {
    if fake.world().nameless {
        return problem(500, "Error", "No names today");
    }
    Json(
        json!({ "user": { "id": "u1", "email": "ada@example.com", "displayName": "Ada", "role": "owner" } }),
    )
    .into_response()
}

async fn sign_out(State(fake): State<Fake>) -> Response {
    let mut world = fake.world();
    world.sign_outs += 1;
    match world.sign_out_status {
        Some(status) => problem(status, "Error", "No sign-outs today"),
        None => StatusCode::NO_CONTENT.into_response(),
    }
}

/// routes/core/deviceAuth.ts.
async fn device_code(
    State(fake): State<Fake>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mut world = fake.world();
    world.codes.push(body);
    let header = |name| headers.get(name).map(|v| v.to_str().unwrap().to_owned());
    world.access = header("cf-access-client-id").zip(header("cf-access-client-secret"));
    if world.redirects {
        let to = [("location", "https://music.example/api/auth/device/code")];
        return (StatusCode::PERMANENT_REDIRECT, to).into_response();
    }
    Json(
        json!({ "device_code": "code.sig", "user_code": "WDJBMJHT", "expires_in": 600, "interval": 1,
        "verification_uri": "https://music.example/device",
        "verification_uri_complete": "https://music.example/device?user_code=WDJB-MJHT" }),
    )
    .into_response()
}

async fn device_token(State(fake): State<Fake>, Json(body): Json<Value>) -> Response {
    assert_eq!(body["device_code"], "code.sig");
    let mut world = fake.world();
    if !world.polls.is_empty() {
        let error = json!({ "error": world.polls.remove(0) });
        return (StatusCode::BAD_REQUEST, Json(error)).into_response();
    }
    Json(json!({ "access_token": TOKEN, "token_type": "Bearer", "expires_in": 31_536_000 }))
        .into_response()
}

async fn libraries() -> Json<Value> {
    Json(json!({ "data": [
        { "id": "books", "name": "Books", "app": "books" },
        { "id": LIBRARY, "name": "Music", "app": "music" },
    ] }))
}

async fn capabilities(State(fake): State<Fake>) -> Json<Value> {
    let installed = !fake.world().no_player;
    Json(
        json!({ "player": { "installed": installed, "managed": null, "backend": null, "version": null,
        "reachable": installed, "error": null }, "sonicSimilarity": false }),
    )
}

fn pick(world: &World, wanted: impl Fn(&Track) -> bool) -> Vec<Value> {
    let found = world.tracks.iter().filter(|track| wanted(track));
    found.map(|track| track.json(world)).collect()
}

async fn album(State(fake): State<Fake>, Path(id): Path<String>) -> Response {
    while fake.world().slow_albums.contains(&id) {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let tracks = pick(&fake.world(), |track| track.album == id);
    let cover = fake.world().cover_of(&id);
    if tracks.is_empty() {
        return problem(404, "Not Found", "Album not found");
    }
    Json(json!({ "albumId": id, "album": id, "albumArtist": "Ada", "artists": [], "coverUrl": cover,
        "year": 1959, "tracks": tracks, "scanRequested": false, "scan": null, "skippedOffline": 0 }))
    .into_response()
}

async fn artist(State(fake): State<Fake>, Json(body): Json<Value>) -> Json<Value> {
    let known = body["query"] == json!({ "artist": "Ada" });
    let tracks = pick(&fake.world(), |_| known);
    Json(json!({ "tracks": tracks, "totalMatchingAlbums": 1, "truncated": true }))
}

async fn tracks(State(fake): State<Fake>, Json(body): Json<Value>) -> Json<Value> {
    let world = fake.world();
    let ids = body["ids"].as_array().unwrap().iter();
    let found = ids.flat_map(|id| pick(&world, |track| json!(track_id(track.n)) == *id));
    Json(json!({ "tracks": found.collect::<Vec<_>>() }))
}

/// routes/core/search.ts.
async fn search(
    State(fake): State<Fake>,
    Query(query): Query<HashMap<String, String>>,
) -> Json<Value> {
    let mut world = fake.world();
    let kind = query.get("kind").map(String::as_str);
    let q = query["q"].trim();
    world
        .searches
        .push(format!("{} {q}", kind.unwrap_or("all")));
    let short = q.encode_utf16().count() < 2;
    let group = |name: &str, rows: &[Value]| {
        let wanted = !short && kind.is_none_or(|kind| kind == name);
        let most = if kind.is_some() { 24 } else { 8 };
        let rows = rows.iter().take(if wanted { most } else { 0 });
        rows.cloned().collect::<Vec<_>>()
    };
    let mut found = json!({ "albums": group("albums", &world.albums),
        "artists": group("artists", &world.artists), "tracks": group("tracks", &world.songs) });
    if kind.is_none() {
        found["credits"] = json!([]);
    }
    Json(found)
}

pub fn album_hit(id: &str, title: &str, artist: &str, rank: u8, title_rank: u8) -> Value {
    json!({ "id": id, "title": title, "artist": artist, "year": 1959, "state": "matched",
        "trackCount": 5, "rank": rank, "titleRank": title_rank, "filesOffline": false })
}

pub fn artist_hit(id: Option<&str>, name: &str, rank: u8) -> Value {
    json!({ "id": id, "name": name, "albumCount": 2, "rank": rank })
}

pub fn track_hit(n: u32, title: &str, album: &str, rank: u8) -> Value {
    json!({ "id": track_id(n), "title": title, "albumId": album, "albumTitle": album,
        "artist": "Ada", "rank": rank })
}

async fn playlists(State(fake): State<Fake>) -> Response {
    let Some(lists) = fake.world().playlists.clone() else {
        return problem(409, "Conflict", "Playlists are turned off.");
    };
    let lists = lists.iter().map(
        |(id, name)| json!({ "id": id, "name": name, "tracks": 3, "durationMs": 0, "mine": true }),
    );
    Json(json!({ "playlists": lists.collect::<Vec<_>>() })).into_response()
}

/// `1-3-2`: those tracks, and one that is not in the library.
async fn playlist(Path(id): Path<String>) -> Json<Value> {
    let item = |id: Value| {
        json!({ "id": "i", "localTrackId": id, "albumId": null, "title": "T",
        "artist": null, "album": null, "durationMs": null })
    };
    let mut items = vec![item(Value::Null)];
    items.extend(
        id.split('-')
            .map(|n| item(json!(track_id(n.parse().unwrap())))),
    );
    Json(
        json!({ "id": id, "name": "Late", "tracks": items.len(), "durationMs": 0, "mine": true,
        "items": items }),
    )
}

async fn events(State(fake): State<Fake>, Json(body): Json<Value>) -> StatusCode {
    record(&fake, &body);
    while fake.world().events_held {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    StatusCode::NO_CONTENT
}

fn record(fake: &Fake, body: &Value) {
    let mut world = fake.world();
    let id = body["localTrackId"].as_str().unwrap();
    let n: u32 = id.rsplit('-').next().unwrap().parse().unwrap();
    let kind = body["kind"].as_str().unwrap();
    world.events.push(format!("{kind} {n}"));
    world.played_ms.push(body["playedMs"].as_u64().unwrap());
    world.event_at.push(body["at"].clone());
    if world.events_unanswered {
        drop(world);
        std::panic::resume_unwind(Box::new("no answer"));
    }
    assert_eq!(body["queueId"].as_str().unwrap().len(), 36);
}

async fn dj(State(fake): State<Fake>, Query(query): Query<HashMap<String, String>>) -> Response {
    let world = fake.world();
    if world.tracks.iter().all(|track| track.measured.is_none()) {
        return problem(404, "Not Found", "The DJ module is off");
    }
    let found = query["ids"].split(',').filter_map(|id| {
        let track = world.tracks.iter().find(|track| track_id(track.n) == id)?;
        Some(json!({ "localTrackId": id, "lufsIntegrated": track.measured.map(|m| m.0),
            "truePeakDbtp": track.measured.and_then(|m| m.1), "analysisPending": track.measured.is_none() }))
    });
    Json(found.collect::<Vec<_>>()).into_response()
}

/// routes/core/images.ts.
async fn cover(State(fake): State<Fake>, Path(id): Path<String>) -> Response {
    let Some(cover) = fake.world().covers.get(&id).cloned() else {
        return problem(404, "Not Found", "No cover for this album");
    };
    if cover.status == 0 {
        return std::future::pending().await;
    }
    let status = StatusCode::from_u16(cover.status).unwrap();
    (status, [("content-type", cover.mime)], cover.body).into_response()
}

async fn stream(
    State(fake): State<Fake>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    let one_byte = headers.get("range").is_some_and(|r| r == "bytes=0-0");
    if one_byte && fake.world().versions_status == Some(0) {
        return std::future::pending().await;
    }
    let open = Open::new(&fake).await;
    let mut world = fake.world();
    let range = headers.get("range").map(|range| range.to_str().unwrap());
    let format = query["format"].clone();
    let rate = query.get("maxBitRate").map_or("", String::as_str);
    let n = id.rsplit('-').next().unwrap().trim_start_matches('0');
    let request = format!("{n} {format}{rate} {}", range.unwrap_or("all"));
    let found = world.tracks.iter().find(|track| track_id(track.n) == id);
    let track = found.cloned();
    if range == Some("bytes=0-0") {
        world.versions += 1;
        if let Some(status) = world.versions_status {
            return problem(status, "Error", "No audio today");
        }
        let Some(track) = track else {
            return problem(404, "Not Found", "Track not found");
        };
        if world.versions_whole {
            drop(world);
            let file = Bytes::from(track.file.clone());
            let whole = body(open, file, Trouble::default(), false);
            // an empty one: no ETag at all
            if track.etag.is_empty() {
                return whole.into_response();
            }
            return ([("etag", track.etag)], whole).into_response();
        }
        let all = format!("bytes 0-0/{}", track.file.len());
        let headers = [("content-range", all), ("etag", track.etag)];
        return (StatusCode::PARTIAL_CONTENT, headers, "x").into_response();
    }
    let from = range.map(|range| {
        let from = range.strip_prefix("bytes=").unwrap().strip_suffix('-');
        from.unwrap().parse::<usize>().unwrap()
    });
    if let (Some(track), Some(from)) = (&track, from)
        && from + 4096 > track.file.len()
    {
        world.tails += 1;
        if let Some(new) = world.swap.take() {
            let old = world.tracks.iter_mut().find(|track| track.n == new.n);
            *old.unwrap() = new;
        }
        // a runtime that shuts down drops `open` at once, which takes this lock
        drop(world);
        return audio(open, track, Some(from), Trouble::default());
    }
    world.audio.push((request, peer.port()));
    if let Some((after, status)) = world.audio_status
        && world.audio.len() > after
    {
        return problem(status, "Error", "No audio today");
    }
    if format == "opus" {
        let opus = if world.opus_first.is_empty() {
            world.opus.clone()
        } else {
            world.opus_first.remove(0)
        };
        let trouble = Trouble {
            cut_after: world.opus_cut,
            ..Trouble::default()
        };
        drop(world);
        let body = body(open, opus.into(), trouble, false);
        return ([("content-type", "audio/ogg")], body).into_response();
    }
    let Some(track) = track else {
        return problem(404, "Not Found", "Track not found");
    };
    let trouble = if world.trouble.is_empty() {
        Trouble::default()
    } else {
        world.trouble.remove(0)
    };
    drop(world);
    audio(open, &track, from.filter(|_| !trouble.no_ranges), trouble)
}

fn audio(open: Open, track: &Track, from: Option<usize>, trouble: Trouble) -> Response {
    let len = track.file.len();
    let file = Bytes::from(track.file.clone()).slice(from.unwrap_or(0)..);
    let response = Response::builder()
        .header("content-type", "audio/wav")
        .header("content-length", file.len())
        .header("etag", &track.etag);
    let response = match from {
        Some(from) => response
            .status(206)
            .header("content-range", format!("bytes {from}-{}/{len}", len - 1)),
        None => response,
    };
    response.body(body(open, file, trouble, true)).unwrap()
}

/// The audio in 4 KB chunks, with its trouble.
fn body(open: Open, mut file: Bytes, trouble: Trouble, after_open: bool) -> Body {
    let (to, mut chunks) = tokio::sync::mpsc::channel::<Result<Bytes, &'static str>>(1);
    tokio::spawn(async move {
        let open = open;
        let mut sent = 0;
        while !file.is_empty() {
            let troubled = [trouble.quiet_after, trouble.cut_after];
            if troubled.into_iter().flatten().any(|after| sent >= after) {
                // not before the decoder has opened the file
                while after_open && open.0.world().tails == 0 {
                    tokio::time::sleep(Duration::from_millis(1)).await;
                }
            }
            if trouble.quiet_after.is_some_and(|after| sent >= after) {
                to.closed().await;
                return;
            }
            if trouble.cut_after.is_some_and(|after| sent >= after) {
                let _ = to.send(Err("cut")).await;
                return;
            }
            let chunk = file.split_to(file.len().min(4096));
            sent += chunk.len();
            if to.send(Ok(chunk)).await.is_err() {
                return;
            }
        }
    });
    Body::from_stream(futures_util::stream::poll_fn(move |cx| {
        chunks.poll_recv(cx)
    }))
}
