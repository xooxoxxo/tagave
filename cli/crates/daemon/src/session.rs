//! Who is signed in. A sign-in made or ended elsewhere is noticed here: while
//! signed out, each command looks at the stored credentials again.

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tagave_api::{ApiError, Client, Creds, CredsError, Secret, Url};
use tagave_proto::{ErrorBody, ErrorCode};
use tokio::sync::watch;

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
    pub server: Url,
    pub api: Client,
    /// Connections of its own: audio that waits for a deck would otherwise
    /// use up the HTTP/2 window it shares with the other calls.
    pub audio: Client,
    pub streams: Streams,
    pub cache: Cache,
    pub levels: Levels,
    creds: Creds,
    /// The library setting, and the library it led to.
    library: Mutex<Option<(Option<String>, String)>>,
}

impl Session {
    pub fn matches_login(&self, fingerprint: &[u8; 32]) -> bool {
        self.creds
            .token
            .as_ref()
            .is_some_and(|t| &t.session_fingerprint() == fingerprint)
    }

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
    /// Raised when the stored credentials may have changed: a look at them
    /// that began before is worth nothing.
    changes: u64,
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
    changed: watch::Sender<()>,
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
            changed: watch::Sender::default(),
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Told when a sign-in begins or ends, or may have been made elsewhere.
    pub fn changes(&self) -> watch::Receiver<()> {
        self.changed.subscribe()
    }

    pub fn current(&self) -> Option<Arc<Session>> {
        self.state().session.clone()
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
        if let Some(session) = self.current() {
            return Ok(session);
        }
        let _one = self.looking.lock().await;
        if let Some(session) = self.current() {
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

    /// `None` when the server or its credentials were changed meanwhile.
    async fn look(&self, urgent: bool) -> Option<Result<Arc<Session>, ErrorBody>> {
        let signed_out = || ErrorBody::new(ErrorCode::NotSignedIn, "Not signed in");
        if let Some((since, why)) = &self.state().locked
            && !urgent
            && since.elapsed() < LOCKED_PAUSE
        {
            return Some(Err(why.clone()));
        }
        let changes = self.state().changes;
        let Some(server) = self.config.read().server.clone() else {
            return Some(Err(signed_out()));
        };
        let creds = self.read(&server).await;
        // `forget` follows a change and waits for this lock
        let mut state = self.state();
        if state.changes != changes || self.config.read().server.as_ref() != Some(&server) {
            return None;
        }
        let creds = match creds {
            Some(Ok(creds)) => creds,
            Some(Err(err)) => {
                let why = errors::creds(&err);
                state.locked = Some((Instant::now(), why.clone()));
                return Some(Err(why));
            }
            None => return Some(Err(signed_out())),
        };
        state.locked = None;
        if creds.token.is_none() || creds.token == state.rejected {
            return Some(Err(signed_out()));
        }
        let session = Arc::new(Session {
            api: Client::new(server.clone(), creds.clone()),
            audio: Client::new(server.clone(), creds.clone()),
            server,
            streams: self.streams.clone(),
            cache: self.cache.clone(),
            levels: Levels::default(),
            creds,
            library: Mutex::default(),
        });
        state.session = Some(session.clone());
        self.hub.signed_in();
        self.changed.send_replace(());
        Some(Ok(session))
    }

    /// `None` when reading them panicked.
    async fn read(&self, server: &Url) -> Option<Result<Creds, CredsError>> {
        let (load, from) = (self.load.clone(), server.clone());
        tokio::task::spawn_blocking(move || load(&from)).await.ok()
    }

    /// tagave answered that this sign-in is over. Checked and ended under
    /// one lock: a late answer to an old sign-in never ends a new one.
    pub fn reject(&self, session: &Arc<Session>) {
        self.end_if(session, true);
    }

    /// Another server: its credentials are read at the next command.
    pub fn forget(&self) {
        self.credentials_changed();
        self.end();
    }

    /// The same server was set again, perhaps after a new sign-in. The session
    /// stays when the stored credentials are still its own.
    pub async fn check_again(&self) {
        let Some(session) = self.credentials_changed() else {
            return;
        };
        let server = self.config.read().server.clone();
        let stored = match &server {
            Some(server) => self.read(server).await,
            None => None,
        };
        if !matches!(stored, Some(Ok(creds)) if creds == session.creds) {
            self.end_if(&session, false);
        }
    }

    /// Ends `session` if it is still the current one, checked and taken out
    /// under one lock, so a new one is never ended in its place. `rejected`:
    /// its token is not read again.
    fn end_if(&self, session: &Arc<Session>, rejected: bool) {
        let mut state = self.state();
        if !state
            .session
            .as_ref()
            .is_some_and(|s| Arc::ptr_eq(s, session))
        {
            return;
        }
        if rejected {
            state.rejected = session.creds.token.clone();
        }
        state.session = None;
        drop(state);
        self.ended_now();
    }

    /// Returns the session there is.
    fn credentials_changed(&self) -> Option<Arc<Session>> {
        let mut state = self.state();
        state.changes += 1;
        state.rejected = None;
        state.locked = None;
        self.changed.send_replace(());
        state.session.clone()
    }

    fn end(&self) {
        let had = self.state().session.take();
        if had.is_some() {
            self.ended_now();
        }
    }

    /// Tells everyone that the session was just taken out of the state.
    fn ended_now(&self) {
        self.hub.signed_out();
        (self.ended)();
        self.changed.send_replace(());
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
