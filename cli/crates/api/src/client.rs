//! The HTTP client. Every request goes through [`Client::send`], which adds
//! the credentials and decides about redirects.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use reqwest::header::{
    AUTHORIZATION, CONTENT_TYPE, DATE, HeaderMap, HeaderValue, InvalidHeaderValue, RANGE,
    WWW_AUTHENTICATE,
};
use reqwest::{Method, Response, Url, redirect};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::types::*;
use crate::{ApiError, Creds, Result, SseStream, access, when};

#[cfg(test)]
mod tests;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// For an answer to start, and between two reads of a body. tagave cuts a
/// stream that sends nothing for 60 s too.
const READ_TIMEOUT: Duration = Duration::from_secs(60);
/// HTTP/2 pings while a request is open: every request shares one connection,
/// and without them a dead one (after sleep, a new network) keeps taking calls.
const PING_INTERVAL: Duration = Duration::from_secs(15);
const PING_TIMEOUT: Duration = Duration::from_secs(15);
/// For a whole call with a JSON answer; never on audio, covers or events.
const CALL_TIMEOUT: Duration = Duration::from_secs(60);
/// For the body of an error.
const ERROR_BODY_TIMEOUT: Duration = Duration::from_secs(10);
const ERROR_BODY_MAX: usize = 64 * 1024;
const ERROR_TEXT_MAX: usize = 300;
/// The largest JSON answer read: far above any real one (a 2,000-track
/// queue is a few MB), low enough that a broken server cannot exhaust the
/// daemon's memory.
const JSON_BODY_MAX: usize = 32 * 1024 * 1024;
/// The most read of an answer whose body is not used (a heartbeat's).
const UNWANTED_BODY_MAX: usize = 64 * 1024;
const MAX_REDIRECTS: usize = 5;
/// The server's caps per request.
const ARTIST_QUEUE_MAX: u32 = 300;
const DJ_TRACKS_MAX: usize = 50;

/// A tagave server, with the credentials for it. Clones share connections.
///
/// The credentials go to the server's origin only. Cookies are not kept.
#[derive(Clone)]
pub struct Client(Arc<Inner>);

struct Inner {
    /// The server's origin: no path, user or password.
    base: Url,
    http: Result<reqwest::Client>,
    creds: Creds,
    next_hop: fn(&Url, &Url, &str) -> Option<Url>,
}

impl fmt::Debug for Client {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_tuple("Client")
            .field(&self.0.base.as_str())
            .finish()
    }
}

/// One request.
pub(crate) struct Call {
    method: Method,
    url: Url,
    body: Option<Vec<u8>>,
    range: Option<String>,
    /// Send the token. Off for the sign-in: the server refuses an old one there.
    bearer: bool,
    timeout: Option<Duration>,
}

impl Call {
    fn new(method: Method, url: Url) -> Self {
        Self {
            method,
            url,
            body: None,
            range: None,
            bearer: true,
            timeout: Some(CALL_TIMEOUT),
        }
    }

    fn json(mut self, body: &impl Serialize) -> Self {
        self.body = Some(serde_json::to_vec(body).expect("request types have string keys"));
        self
    }

    /// An answer that is read for as long as it lasts.
    fn streaming(mut self) -> Self {
        self.timeout = None;
        self
    }
}

impl Client {
    /// `base` is the server's address; only its origin is used.
    pub fn new(mut base: Url, creds: Creds) -> Self {
        base.set_path("/");
        base.set_query(None);
        base.set_fragment(None);
        // these two fail only on an address without a host, where no request works
        let _ = base.set_username("");
        let _ = base.set_password(None);
        let mut http = reqwest::Client::builder()
            .redirect(redirect::Policy::none())
            .referer(false)
            .connect_timeout(CONNECT_TIMEOUT)
            .read_timeout(READ_TIMEOUT)
            .http2_keep_alive_interval(PING_INTERVAL)
            .http2_keep_alive_timeout(PING_TIMEOUT)
            .user_agent(concat!("tagave-cli/", env!("CARGO_PKG_VERSION")));
        // a proxy (http_proxy) reads a plain http request, credentials
        // included; an https one it only tunnels
        if base.scheme() != "https" {
            http = http.no_proxy();
        }
        let http = http.build().map_err(net);
        Self(Arc::new(Inner {
            base,
            http,
            creds,
            next_hop,
        }))
    }

    /// The server's origin, as requests go to it.
    pub fn origin(&self) -> &Url {
        &self.0.base
    }

    /// The server's version. Needs a sign-in.
    pub async fn version(&self) -> Result<String> {
        #[derive(Deserialize)]
        struct Version {
            version: String,
        }
        Ok(self.get::<Version>(&["version"], &[]).await?.version)
    }

    pub async fn me(&self) -> Result<Me> {
        #[derive(Deserialize)]
        struct Answer {
            user: Me,
        }
        Ok(self.get::<Answer>(&["auth", "me"], &[]).await?.user)
    }

    /// Every library on the server, books included (`app`).
    pub async fn libraries(&self) -> Result<Vec<Library>> {
        #[derive(Deserialize)]
        struct Answer {
            data: Vec<Library>,
        }
        Ok(self.get::<Answer>(&["libraries"], &[]).await?.data)
    }

    /// [`ApiError::NoPlayer`] when the server has no player.
    pub async fn capabilities(&self, lib: &str) -> Result<Capabilities> {
        let found: Capabilities = self.get(&["capabilities"], &[("libraryId", lib)]).await?;
        if found.player.installed {
            Ok(found)
        } else {
            Err(ApiError::NoPlayer)
        }
    }

    /// Best matches first. Under two characters the server finds nothing.
    pub async fn search(
        &self,
        lib: &str,
        q: &str,
        kind: Option<SearchKind>,
    ) -> Result<SearchResults> {
        let mut query = vec![("q", q)];
        query.extend(kind.map(|kind| ("kind", kind.as_str())));
        self.get(&["libraries", lib, "search"], &query).await
    }

    /// `Http(409, _)` when the server's playlists are turned off.
    pub async fn playlists(&self) -> Result<Vec<PlaylistSummary>> {
        #[derive(Deserialize)]
        struct Answer {
            playlists: Vec<PlaylistSummary>,
        }
        Ok(self
            .get::<Answer>(&["me", "playlists"], &[])
            .await?
            .playlists)
    }

    pub async fn playlist(&self, id: &str) -> Result<Playlist> {
        self.get(&["me", "playlists", id], &[]).await
    }

    /// An album's tracks in order.
    pub async fn album_queue(&self, album_id: &str) -> Result<QueueResult> {
        let album: AlbumQueue = self
            .get(&["player", "albums", album_id, "queue"], &[])
            .await?;
        Ok(album.into())
    }

    /// An artist's tracks, at most 300.
    pub async fn artist_queue(
        &self,
        lib: &str,
        artist: &ArtistRef,
        shuffle: bool,
    ) -> Result<QueueResult> {
        let query = match artist {
            ArtistRef::Id(id) => json!({ "artistId": id }),
            ArtistRef::Name(name) => json!({ "artist": name }),
        };
        let mode = if shuffle { "shuffle" } else { "order" };
        let body = json!({ "query": query, "mode": mode, "maxTracks": ARTIST_QUEUE_MAX });
        self.post(&["libraries", lib, "albums", "queue"], &body)
            .await
    }

    /// These tracks in this order; ids not in the library are left out.
    pub async fn tracks(&self, ids: &[String]) -> Result<Vec<QueueTrack>> {
        #[derive(Deserialize)]
        struct Answer {
            tracks: Vec<QueueTrack>,
        }
        let mut tracks = Vec::with_capacity(ids.len());
        for ids in ids.chunks(QUEUE_MAX_ITEMS) {
            let answer: Answer = self
                .post(&["player", "tracks"], &json!({ "ids": ids }))
                .await?;
            tracks.extend(answer.tracks);
        }
        Ok(tracks)
    }

    pub async fn queue(&self) -> Result<QueueState> {
        let url = self.api(&["me", "player", "queue"]);
        let response = self.success(Call::new(Method::GET, url)).await?;
        let date = response.headers().get(DATE).cloned();
        let mut queue: QueueState = read_json(response).await?;
        let date = date.as_ref().and_then(|date| date.to_str().ok());
        let written = queue.updated_at.as_deref();
        queue.age_ms = date
            .zip(written)
            .and_then(|(date, at)| when::age_ms(date, at));
        Ok(queue)
    }

    /// [`ApiError::Conflict`] when the queue changed since `w.revision`, or
    /// another device plays it.
    pub async fn put_queue(&self, w: &QueueWrite) -> Result<QueueWritten> {
        let call = Call::new(Method::PUT, self.api(&["me", "player", "queue"])).json(w);
        self.answer(call).await.map_err(|err| match err {
            ApiError::Http(409, _) => ApiError::Conflict,
            other => other,
        })
    }

    pub async fn clear_queue(&self, revision: u64, device: &str) -> Result<()> {
        self.done(Call::new(
            Method::DELETE,
            self.api(&["me", "player", "queue", "at", &revision.to_string(), device]),
        ))
        .await
        .map_err(|err| match err {
            ApiError::Http(409, _) => ApiError::Conflict,
            other => other,
        })
    }

    /// This device's state: every 5 s, and on a change.
    pub async fn heartbeat(&self, s: &DeviceState) -> Result<()> {
        self.done(Call::new(Method::PUT, self.api(&["me", "player", "device"])).json(s))
            .await
    }

    /// This device is going away.
    pub async fn leave(&self, device_id: &str) -> Result<()> {
        let url = self.api(&["me", "player", "device", device_id]);
        self.done(Call::new(Method::DELETE, url)).await
    }

    /// [`ApiError::DeviceOffline`] when the device is not online.
    pub async fn command(&self, c: &PlayerCommand) -> Result<()> {
        let url = self.api(&["me", "player", "command"]);
        let call = Call::new(Method::POST, url).json(&CommandBody::from(c));
        self.done(call).await.map_err(offline)
    }

    /// Plays a queue on another device; returns the revision written. The
    /// queue is unchanged after [`ApiError::DeviceOffline`],
    /// [`ApiError::NotInLibrary`] and [`ApiError::PlayerServer`].
    pub async fn handoff(&self, h: &Handoff) -> Result<u64> {
        let written: Result<QueueWritten> = self.post(&["me", "player", "handoff"], h).await;
        match written {
            Ok(written) => Ok(written.revision),
            Err(ApiError::Http(400, detail))
                if detail.ends_with("none of these tracks is in the library") =>
            {
                Err(ApiError::NotInLibrary)
            }
            Err(err) => Err(offline(err)),
        }
    }

    /// Connects to the person's event stream, which then reconnects by itself.
    pub async fn events(&self) -> Result<SseStream> {
        SseStream::open(self.clone()).await
    }

    pub(crate) async fn connect_events(&self) -> Result<Response> {
        let url = self.api(&["me", "player", "events"]);
        self.success(Call::new(Method::GET, url).streaming()).await
    }

    /// A track's audio. `range` is the first and the last byte, for
    /// [`StreamFormat::Original`] only; check for status 206, since a server
    /// may send the whole file instead.
    ///
    /// The body fails after 60 s without a read, also when the caller is the
    /// one that stopped reading: ask again from the byte reached.
    pub async fn stream(
        &self,
        track_id: &str,
        fmt: StreamFormat,
        range: Option<(u64, Option<u64>)>,
    ) -> Result<Response> {
        let mut url = self.api(&["player", "stream", track_id]);
        let original = fmt == StreamFormat::Original;
        match fmt {
            StreamFormat::Original => url.query_pairs_mut().append_pair("format", "original"),
            StreamFormat::Opus { max_kbps } => url
                .query_pairs_mut()
                .append_pair("format", "opus")
                .append_pair("maxBitRate", &max_kbps.to_string()),
        };
        let mut call = Call::new(Method::GET, url).streaming();
        call.range = range.filter(|_| original).map(|(first, last)| {
            format!(
                "bytes={first}-{}",
                last.map(|last| last.to_string()).unwrap_or_default()
            )
        });
        self.success(call).await
    }

    /// The image at a track's `cover_url`.
    pub async fn artwork(&self, cover_url: &str) -> Result<Response> {
        let base = &self.0.base;
        let url = base
            .join(cover_url)
            .ok()
            .filter(|url| same_origin(base, url));
        self.success(Call::new(Method::GET, url.ok_or(ApiError::Redirect)?).streaming())
            .await
    }

    pub async fn play_event(&self, e: &PlayEvent) -> Result<()> {
        self.done(Call::new(Method::POST, self.api(&["player", "events"])).json(e))
            .await
    }

    /// The DJ module's measurements of these tracks; asking queues the missing
    /// ones. `Http(404, _)` when the module is off.
    pub async fn dj_tracks(&self, ids: &[String]) -> Result<Vec<DjTrack>> {
        let mut tracks = Vec::with_capacity(ids.len());
        for ids in ids.chunks(DJ_TRACKS_MAX) {
            let found: Vec<DjTrack> = self
                .get(&["me", "dj", "tracks"], &[("ids", &ids.join(","))])
                .await?;
            tracks.extend(found);
        }
        Ok(tracks)
    }

    /// Signs this terminal out on the server. `Ok` also when it was signed out
    /// already; after an error it may still be signed in, so keep its token.
    pub async fn sign_out_current(&self) -> Result<()> {
        let url = self.api(&["me", "terminals", "current"]);
        match self.done(Call::new(Method::DELETE, url)).await {
            Err(ApiError::Unauthorized) => Ok(()),
            // signed out elsewhere while this request ran
            Err(ApiError::Http(404, detail)) if detail == "No such terminal" => Ok(()),
            other => other,
        }
    }

    /// A POST of the device-code sign-in, without the token. The answer comes
    /// back whatever its status, unless Access or a redirect is in the way.
    pub(crate) async fn post_sign_in(&self, path: &str, body: &impl Serialize) -> Result<Response> {
        let mut url = self.0.base.clone();
        url.set_path(path);
        let mut call = Call::new(Method::POST, url).json(body);
        call.bearer = false;
        self.send(call).await
    }

    /// `/api/v1/…`, each segment escaped.
    fn api(&self, segments: &[&str]) -> Url {
        let mut url = self.0.base.clone();
        if let Ok(mut path) = url.path_segments_mut() {
            path.clear().extend(["api", "v1"]).extend(segments);
        }
        url
    }

    async fn get<T: DeserializeOwned>(
        &self,
        segments: &[&str],
        query: &[(&str, &str)],
    ) -> Result<T> {
        let mut url = self.api(segments);
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query);
        }
        self.answer(Call::new(Method::GET, url)).await
    }

    async fn post<T: DeserializeOwned>(
        &self,
        segments: &[&str],
        body: &impl Serialize,
    ) -> Result<T> {
        self.answer(Call::new(Method::POST, self.api(segments)).json(body))
            .await
    }

    async fn done(&self, call: Call) -> Result<()> {
        drain(self.success(call).await?, UNWANTED_BODY_MAX).await;
        Ok(())
    }

    async fn answer<T: DeserializeOwned>(&self, call: Call) -> Result<T> {
        read_json(self.success(call).await?).await
    }

    /// Sends and turns every answer but a success into its error.
    async fn success(&self, call: Call) -> Result<Response> {
        let response = self.send(call).await?;
        let status = response.status();
        if status.is_success() {
            let is_page = response
                .headers()
                .get(CONTENT_TYPE)
                .is_some_and(|value| value.as_bytes().starts_with(b"text/html"));
            if is_page {
                return Err(ApiError::Http(
                    status.as_u16(),
                    "a web page, not tagave's answer".into(),
                ));
            }
            return Ok(response);
        }
        let from_proxy = response.headers().contains_key(WWW_AUTHENTICATE);
        let problem = self.problem(response).await;
        Err(match (status.as_u16(), problem) {
            // what every route here answers without a session; a proxy's 401
            // says nothing about this terminal
            (401, Some(problem))
                if !from_proxy
                    && problem.title == "Unauthorized"
                    && problem.detail.as_deref() == Some("Authentication required") =>
            {
                ApiError::Unauthorized
            }
            (404, Some(problem))
                if problem.detail.as_deref()
                    == Some("The player is not installed on this server") =>
            {
                ApiError::NoPlayer
            }
            (502, Some(problem)) => ApiError::PlayerServer(self.printable(problem)),
            (status, problem) => {
                let text = problem.map(|problem| self.printable(problem));
                ApiError::Http(status, text.unwrap_or_default())
            }
        })
    }

    /// The error as tagave sends it (RFC 9457); `None` when the answer is not one.
    async fn problem(&self, mut response: Response) -> Option<Problem> {
        let status = response.status().as_u16();
        let mut body = Vec::new();
        let read = async {
            while let Ok(Some(chunk)) = response.chunk().await {
                body.extend_from_slice(&chunk);
                if body.len() > ERROR_BODY_MAX {
                    break;
                }
            }
        };
        tokio::time::timeout(ERROR_BODY_TIMEOUT, read).await.ok()?;
        let problem: Problem = serde_json::from_slice(&body).ok()?;
        (problem.status == status).then_some(problem)
    }

    /// The line an error explains itself with; empty when it holds a secret.
    fn printable(&self, problem: Problem) -> String {
        let text = problem.detail.unwrap_or(problem.title);
        let creds = &self.0.creds;
        let mut secrets = creds
            .token
            .iter()
            .chain(creds.access.iter().map(|(_, secret)| secret))
            .map(|secret| secret.expose());
        if secrets.any(|secret| !secret.is_empty() && text.contains(secret)) {
            return String::new();
        }
        without_controls(&text)
            .chars()
            .take(ERROR_TEXT_MAX)
            .collect()
    }

    /// The one place a request leaves from. Returns any answer except an
    /// Access login or denial, and redirects.
    async fn send(&self, call: Call) -> Result<Response> {
        let inner = &*self.0;
        let http = inner.http.as_ref().map_err(Clone::clone)?;
        let headers = self.headers(&call).map_err(|_| ApiError::BadCredentials)?;
        let mut url = call.url;
        for _ in 0..=MAX_REDIRECTS {
            let mut request = http
                .request(call.method.clone(), url.clone())
                .headers(headers.clone());
            if let Some(body) = &call.body {
                request = request.body(body.clone());
            }
            if let Some(timeout) = call.timeout {
                request = request.timeout(timeout);
            }
            let response = request.send().await.map_err(net)?;
            let status = response.status();
            if access::is_denial(status, response.headers()) {
                return Err(ApiError::AccessDenied);
            }
            let Some(location) =
                access::location(response.headers()).filter(|_| status.is_redirection())
            else {
                return Ok(response);
            };
            if url.join(location).is_ok_and(|to| access::is_login(&to)) {
                return Err(ApiError::AccessLogin);
            }
            // 301 to 303 may turn a write into a GET
            let keeps_method = call.method == Method::GET || matches!(status.as_u16(), 307 | 308);
            url = (inner.next_hop)(&inner.base, &url, location)
                .filter(|_| keeps_method)
                .ok_or(ApiError::Redirect)?;
        }
        Err(ApiError::Redirect)
    }

    fn headers(&self, call: &Call) -> Result<HeaderMap, InvalidHeaderValue> {
        let hidden = |value: &str| {
            HeaderValue::from_str(value).map(|mut value| {
                value.set_sensitive(true);
                value
            })
        };
        let mut headers = HeaderMap::new();
        let creds = &self.0.creds;
        if let Some(token) = creds.token.as_ref().filter(|_| call.bearer) {
            headers.insert(
                AUTHORIZATION,
                hidden(&format!("Bearer {}", token.expose()))?,
            );
        }
        if let Some((id, secret)) = &creds.access {
            headers.insert(access::CLIENT_ID, hidden(id)?);
            headers.insert(access::CLIENT_SECRET, hidden(secret.expose())?);
        }
        if call.body.is_some() {
            headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        }
        if let Some(range) = &call.range {
            headers.insert(RANGE, HeaderValue::from_str(range)?);
        }
        Ok(headers)
    }
}

#[derive(Deserialize)]
struct Problem {
    status: u16,
    title: String,
    detail: Option<String>,
}

/// Text from the server that cannot steer the terminal or turn the line
/// around.
pub(crate) fn without_controls(text: &str) -> String {
    let turns = |c: &char| matches!(c, '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}');
    let chars = text.chars().filter(|c| !c.is_control() && !turns(c));
    chars.collect()
}

/// Where a redirect may go: the configured origin, when that is https.
fn next_hop(configured: &Url, from: &Url, location: &str) -> Option<Url> {
    let to = from.join(location).ok()?;
    (configured.scheme() == "https" && same_origin(configured, &to)).then_some(to)
}

/// A user or password in the address would replace the bearer.
fn same_origin(configured: &Url, to: &Url) -> bool {
    to.origin() == configured.origin() && to.username().is_empty() && to.password().is_none()
}

/// Reads a body nobody wants to its end, so the next call can use the
/// connection. Past `max` bytes it stops, and the connection is lost: false.
async fn drain(mut response: Response, max: usize) -> bool {
    let mut read = 0;
    while let Ok(Some(chunk)) = response.chunk().await {
        read += chunk.len();
        if read > max {
            return false;
        }
    }
    true
}

/// serde_json's messages quote values, so only the place is kept.
pub(crate) async fn read_json<T: DeserializeOwned>(response: Response) -> Result<T> {
    read_json_within(response, JSON_BODY_MAX).await
}

/// `read_json`, failing once the body passes `max` bytes, before it is all
/// held in memory.
async fn read_json_within<T: DeserializeOwned>(mut response: Response, max: usize) -> Result<T> {
    let status = response.status().as_u16();
    let too_big = || ApiError::Http(status, format!("an answer over {max} bytes"));
    if response
        .content_length()
        .is_some_and(|len| len > max as u64)
    {
        return Err(too_big());
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(net)? {
        if body.len() + chunk.len() > max {
            return Err(too_big());
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|err| {
        let place = format!(
            "unexpected answer at line {} column {}",
            err.line(),
            err.column()
        );
        ApiError::Http(status, place)
    })
}

fn offline(err: ApiError) -> ApiError {
    match err {
        ApiError::Http(404, detail) if detail == "That device is not online" => {
            ApiError::DeviceOffline
        }
        other => other,
    }
}

/// The innermost cause, without the address: its query can hold a search.
pub(crate) fn net(err: reqwest::Error) -> ApiError {
    let kind = if err.is_connect() {
        ApiError::Connect
    } else {
        ApiError::Net
    };
    if err.is_timeout() {
        return kind("timed out".into());
    }
    let err = err.without_url();
    let mut cause: &dyn std::error::Error = &err;
    while let Some(source) = cause.source() {
        cause = source;
    }
    kind(cause.to_string())
}
