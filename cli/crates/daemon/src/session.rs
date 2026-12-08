//! Who is signed in. A sign-in made or ended elsewhere is noticed here: while
//! signed out, each command looks at the stored credentials again.

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tagave_api::{ApiError, Client, Creds, CredsError, Secret, Url};
use tagave_proto::{ErrorBody, ErrorCode};

use crate::SharedConfig;
use crate::cache::Cache;
use crate::errors;
use crate::fetch::Streams;
use crate::hub::Hub;
use crate::loudness::Levels;

/// Reads a server's credentials. May wait for the person to unlock a keychain.
pub type LoadCreds = Arc<dyn Fn(&Url) -> Result<Creds, CredsError> + Send + Sync>;

/// How long a keychain that refused is left alone, so that a status bar
/// asking every second does not bring up a prompt every second.
const LOCKED_PAUSE: Duration = Duration::from_secs(30);

/// One sign-in.
pub(crate) struct Session {
    pub api: Client,
    /// Connections of its own: audio that waits for a deck would otherwise
    /// use up the HTTP/2 window it shares with the other calls.
    pub audio: Client,
    pub streams: Streams,
    pub cache: Cache,
    pub levels: Levels,
    token: Secret,
    /// The library setting, and the library it led to.
    library: Mutex<Option<(Option<String>, String)>>,
}

impl Session {
    /// The library to play from, on a server that has the player.
    pub async fn library(&self, wanted: Option<String>) -> Result<String, ErrorBody> {
        let known = || self.library.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((asked, found)) = &*known()
            && *asked == wanted
        {
            return Ok(found.clone());
        }
        let id = match &wanted {
            Some(id) => id.clone(),
            None => {
                let all = self.api.libraries().await;
                let all = all.map_err(|err| errors::body(&err))?;
                let music = all.into_iter().find(|library| library.app == "music");
                music
                    .ok_or_else(|| ErrorBody::new(ErrorCode::NotFound, "No music library"))?
                    .id
            }
        };
        let checked = self.api.capabilities(&id).await;
        checked.map_err(|err| errors::body(&err))?;
        *known() = Some((wanted, id.clone()));
        Ok(id)
    }
}

#[derive(Default)]
struct State {
    session: Option<Arc<Session>>,
    /// The token the server refused: reading it again changes nothing.
    rejected: Option<Secret>,
    locked: Option<(Instant, ErrorBody)>,
}

pub(crate) struct Accounts {
    config: SharedConfig,
    load: LoadCreds,
    cache: Cache,
    /// One cap, whoever is signed in.
    streams: Streams,
    hub: Arc<Hub>,
    /// Tells the player that a sign-in ended.
    ended: Box<dyn Fn() + Send + Sync>,
    state: Mutex<State>,
    /// One look at the credentials at a time.
    looking: tokio::sync::Mutex<()>,
}

impl Accounts {
    pub fn new(
        config: SharedConfig,
        load: LoadCreds,
        cache: Cache,
        hub: Arc<Hub>,
        ended: Box<dyn Fn() + Send + Sync>,
    ) -> Self {
        Self {
            config,
            load,
            cache,
            streams: Streams::default(),
            hub,
            ended,
            state: Mutex::default(),
            looking: tokio::sync::Mutex::default(),
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn is_current(&self, session: &Arc<Session>) -> bool {
        let state = self.state();
        state
            .session
            .as_ref()
            .is_some_and(|s| Arc::ptr_eq(s, session))
    }

    /// The sign-in, or `not_signed_in`. `urgent`: the person did something
    /// that is worth a keychain prompt.
    pub async fn session(&self, urgent: bool) -> Result<Arc<Session>, ErrorBody> {
        let current = || self.state().session.clone();
        if let Some(session) = current() {
            return Ok(session);
        }
        let _one = self.looking.lock().await;
        if let Some(session) = current() {
            return Ok(session);
        }
        let found = loop {
            if let Some(found) = self.look(urgent).await {
                break found;
            }
        };
        if found.is_err() {
            self.hub.signed_out();
        }
        found
    }

    /// `None` when the server was changed meanwhile.
    async fn look(&self, urgent: bool) -> Option<Result<Arc<Session>, ErrorBody>> {
        let signed_out = || ErrorBody::new(ErrorCode::NotSignedIn, "Not signed in");
        if let Some((since, why)) = &self.state().locked
            && !urgent
            && since.elapsed() < LOCKED_PAUSE
        {
            return Some(Err(why.clone()));
        }
        let Some(server) = self.config.read().server.clone() else {
            return Some(Err(signed_out()));
        };
        let (load, from) = (self.load.clone(), server.clone());
        let creds = tokio::task::spawn_blocking(move || load(&from)).await;
        // `forget` follows a change and waits for this lock
        let mut state = self.state();
        if self.config.read().server.as_ref() != Some(&server) {
            return None;
        }
        let creds = match creds {
            Ok(Ok(creds)) => creds,
            Ok(Err(err)) => {
                let why = ErrorBody::new(ErrorCode::NotSignedIn, err.to_string());
                state.locked = Some((Instant::now(), why.clone()));
                return Some(Err(why));
            }
            Err(_) => return Some(Err(signed_out())),
        };
        state.locked = None;
        let token = creds.token.clone();
        let Some(token) = token.filter(|token| state.rejected.as_ref() != Some(token)) else {
            return Some(Err(signed_out()));
        };
        let session = Arc::new(Session {
            api: Client::new(server.clone(), creds.clone()),
            audio: Client::new(server, creds),
            streams: self.streams.clone(),
            cache: self.cache.clone(),
            levels: Levels::default(),
            token,
            library: Mutex::default(),
        });
        state.session = Some(session.clone());
        self.hub.signed_in();
        Some(Ok(session))
    }

    /// tagave answered that this sign-in is over.
    pub fn reject(&self, session: &Arc<Session>) {
        if self.is_current(session) {
            self.state().rejected = Some(session.token.clone());
            self.end();
        }
    }

    /// Another server: its credentials are read at the next command.
    pub fn forget(&self) {
        {
            let mut state = self.state();
            state.rejected = None;
            state.locked = None;
        }
        self.end();
    }

    fn end(&self) {
        let had = self.state().session.take();
        if had.is_some() {
            self.hub.signed_out();
            (self.ended)();
        }
    }

    /// An API error as the socket shows it; a 401 from tagave also ends the
    /// sign-in. A proxy's 401 does not.
    pub fn failed(&self, session: &Arc<Session>, err: &ApiError) -> ErrorBody {
        if *err == ApiError::Unauthorized {
            self.reject(session);
        }
        errors::body(err)
    }
}
