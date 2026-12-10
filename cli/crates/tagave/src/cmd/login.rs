//! `login`, `logout` and `whoami`. They ask the server themselves.

use std::time::Duration;

use qrcode::render::unicode::Dense1x2;
use qrcode::{EcLevel, QrCode};
use serde_json::json;
use tagave::client::{Client, wait_for_end};
use tagave::out::{self, Failure, Waiting};
use tagave::servers::{self, Note};
use tagave::{machine, secret};
use tagave_api::{ApiError, Creds, CredsError, DeviceCode, LoginError, Storage, Url, device_login};
use tagave_daemon::{Config, api_error, creds_error, paths};
use tagave_proto::{Command, ConfigSetArgs, ErrorBody, ErrorCode, LoginCheckArgs};
use tokio::runtime::Runtime;
use tokio::task::JoinSet;

/// How long the server may take to say who this is, or to sign this terminal
/// out.
const ANSWER: Duration = Duration::from_secs(10);
const UNCONFIRMED: &str =
    "Server sign-out not confirmed: Settings › Account & security › Trusted devices";
/// After a new sign-in, when the one it replaced may still work.
const OLD_UNCONFIRMED: &str = "Earlier sign-in: server sign-out not confirmed: \
     Settings › Account & security › Trusted devices";
/// A failed login could not put the sign-in from before back.
const OLD_LOST: &str = "Earlier sign-in: may be gone from this machine but still valid on \
     the server: tagave logout, or Settings › Account & security › Trusted devices";
/// Black on white, whatever the terminal's colours: not every camera reads a
/// code in reverse.
const PAPER: &str = "\x1b[38;5;16;48;5;231m";

fn runtime() -> Result<Runtime, Failure> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|err| Failure::new(err.to_string()))
}

fn config() -> Result<Config, Failure> {
    Config::load(&paths().config).map_err(|err| Failure::new(err.to_string()))
}

fn not_signed_in() -> Failure {
    ErrorBody::new(ErrorCode::NotSignedIn, "Not signed in").into()
}

pub fn login(url: Option<String>, access_id: Option<String>) -> Result<(), Failure> {
    let mut config = config()?;
    if let Some(mut url) = url {
        if !url.contains("://") {
            url.insert_str(0, "https://");
        }
        let set = config.set("server", &url);
        set.map_err(|err| Failure::new(err.to_string()))?;
    }
    let server = config.server.clone();
    let server = server.ok_or_else(|| Failure::new("Server address: missing"))?;
    // read again when the new sign-in is stored; here for the Access token,
    // and so that a locked keychain is said before the code is shown
    let stored = match machine::load_creds(&server) {
        Err(CredsError::Damaged) => Creds::default(),
        stored => stored.map_err(|err| unstored(&err))?,
    };
    // before the code, so that nobody approves a sign-in for nothing; and
    // again when it is stored
    // a player that is there but cannot be reached is said now, not after
    // the code was approved
    Client::running()?;
    let access = match access_id {
        Some(id) => Some((id, secret::read("Access client secret")?)),
        None => stored.access.clone(),
    };

    let mut creds = Creds {
        token: None,
        access,
    };
    let rt = runtime()?;
    let client = tagave_api::Client::new(server.clone(), creds.clone());
    let mut waiting = None;
    let token = rt.block_on(device_login(&client, &config.name, |code| {
        show(code);
        waiting = Some(Waiting::show());
    }));
    drop(waiting);
    creds.token = Some(token.map_err(|err| match err {
        LoginError::Api(ApiError::Redirect) if server.scheme() == "http" => {
            Failure::new("The server redirects: use its https address")
        }
        LoginError::Api(err) => api_error(&err).into(),
        err => Failure::new(err.to_string()),
    })?);

    let client = tagave_api::Client::new(server.clone(), creds.clone());
    // before it is stored: a proxy may keep the token from the server
    let kept = rt.block_on(person(&client)).and_then(|person| {
        let (storage, replaced) = replace(&server, &creds)?;
        Ok((person, storage, replaced))
    });
    let (person, storage, replaced) = kept.inspect_err(|_| {
        // nobody has this sign-in now
        rt.block_on(sign_out(&client));
    })?;
    // nobody uses the sign-in from before now, and it would stay valid. Ended
    // before anything more is written: writing can end this program (a
    // closed pipe).
    let mut ended = !replaced.unread;
    for mut old in replaced.sessions() {
        if old.token != creds.token {
            if creds.access.is_some() {
                old.access.clone_from(&creds.access);
            }
            ended &= rt.block_on(sign_out(&tagave_api::Client::new(server.clone(), old)));
        }
    }
    out::line(format!(
        "Signed in{person} · this terminal is \"{}\"",
        out::clean(&config.name)
    ));
    if storage == Storage::File {
        out::line("Credentials: ~/.config/tagave/credentials");
    }
    if !ended {
        // it may still work, and `logout` no longer has it to revoke
        out::line(OLD_UNCONFIRMED);
    }
    Ok(())
}

/// The sign-in a login replaced.
struct Replaced {
    file: Option<Creds>,
    keychain: Option<Creds>,
    unread: bool,
}

impl Replaced {
    /// Distinct server sessions we could read before replacing or deleting them.
    fn sessions(self) -> Vec<Creds> {
        let mut sessions = Vec::<Creds>::new();
        for c in [self.file, self.keychain].into_iter().flatten() {
            if c.token.is_some() && !sessions.iter().any(|old| old.token == c.token) {
                sessions.push(c);
            }
        }
        sessions
    }
}

fn replace(server: &Url, creds: &Creds) -> Result<(Storage, Replaced), Failure> {
    let held = hold_login()?;
    let each = machine::load_each(server).map_err(|err| unstored(&err))?;
    let note = servers::list().ok().and_then(|list| list.get(server));
    let available = each.keychain.is_some();
    let mut unread = !available && note.is_some_and(|n| n.keychain);
    let mut previous = |entry| match entry {
        Ok(value) => Ok(value),
        Err(CredsError::Damaged) => {
            unread = true;
            Ok(None)
        }
        Err(err) => Err(unstored(&err)),
    };
    let file = previous(each.file)?;
    let keychain = previous(each.keychain.unwrap_or(Ok(None)))?;
    let before = Replaced {
        file,
        keychain,
        unread,
    };
    // A player started over SSH may only see the credential file it already uses.
    let keep_file = before.file.is_some() && Client::running()?.is_some();
    let place = if available && !keep_file {
        Storage::Keychain
    } else {
        Storage::File
    };
    let noted = servers::change(|list| list.set(server, Some(Note::with(note, place))));
    noted.map_err(|err| Failure::new(format!("{}: {err}", paths().servers.display())))?;
    let stored = if place == Storage::Keychain {
        machine::save_creds(server, creds)
    } else {
        machine::save_to(server, creds, Storage::File).map(|()| Storage::File)
    };
    let storage = stored.map_err(|err| {
        let _ = servers::change(|list| list.set(server, note));
        unstored(&err)
    })?;
    drop(held);
    use_it(server, creds).inspect_err(|_| undo(server, creds, &before, note, storage))?;
    // Only clean the secondary store if a newer login hasn't replaced ours.
    let Ok(_held) = hold_login() else {
        return Ok((storage, before));
    };
    if machine::load_creds(server).is_ok_and(|now| now.token == creds.token) {
        let mut current = Note::with(None, storage);
        if storage == Storage::File {
            current.keychain = if available {
                before.keychain.is_some()
                    && machine::delete_from(server, Storage::Keychain).is_err()
            } else {
                note.is_some_and(|n| n.keychain)
            };
        }
        let _ = servers::change(|list| list.set(server, Some(current)));
    }
    Ok((storage, before))
}

fn hold_login() -> Result<Option<std::fs::File>, Failure> {
    servers::hold_login().map_err(|err| match err.kind() {
        // the caller ends the new sign-in
        std::io::ErrorKind::WouldBlock => Failure::new(
            "another tagave login is still storing its sign-in: this sign-in is ended; \
             sign in again",
        ),
        _ => {
            let lock = paths().servers.with_extension("login");
            Failure::new(format!("{}: {err}", lock.display()))
        }
    })
}

/// ` as ada@example.com`. Empty when the server or the network fails: the
/// sign-in itself may be fine.
async fn person(client: &tagave_api::Client) -> Result<String, Failure> {
    match tokio::time::timeout(ANSWER, client.me()).await {
        Ok(Ok(me)) => Ok(format!(" as {}", out::clean(&me.email))),
        Ok(Err(
            err @ (ApiError::Unauthorized
            | ApiError::AccessLogin
            | ApiError::AccessDenied
            | ApiError::BadCredentials
            | ApiError::Redirect
            // a proxy's
            | ApiError::Http(401 | 403, _)),
        )) => Err(Failure::new(api_error(&err).message)),
        _ => Ok(String::new()),
    }
}

/// Has the daemon read the stored sign-in, and checks that it can use it.
fn use_it(server: &Url, creds: &Creds) -> Result<(), Failure> {
    // also when it is the same: the daemon then reads the credentials again
    let set = Command::ConfigSet(ConfigSetArgs {
        key: "server".into(),
        value: server.to_string(),
    });
    let mut daemon = Client::connect()?;
    daemon.call(&set)?;
    let token = creds.token.as_ref().ok_or_else(not_signed_in)?;
    let check = Command::LoginCheck(LoginCheckArgs {
        fingerprint: token.session_fingerprint(),
    });
    daemon.call(&check).map_err(|why| {
        let why = why.message;
        Failure::new(format!("The player cannot use this sign-in: {why}"))
    })?;
    Ok(())
}

/// Restore the entries the failed login changed, in their original stores.
fn undo(server: &Url, creds: &Creds, before: &Replaced, noted: Option<Note>, storage: Storage) {
    let lost = || out::note(OLD_LOST);
    let Ok(_held) = servers::hold_login() else {
        return lost();
    };
    let Ok(now) = machine::load_creds(server) else {
        return lost();
    };
    if now.token != creds.token {
        return;
    }
    let previous = match storage {
        Storage::Keychain => &before.keychain,
        Storage::File => &before.file,
    };
    if storage == Storage::Keychain
        && let Some(file) = &before.file
        && machine::save_to(server, file, Storage::File).is_err()
    {
        return lost();
    }
    let restored = match previous {
        Some(old) => machine::save_to(server, old, storage),
        None => machine::delete_from(server, storage),
    };
    if restored.is_err() {
        return lost();
    }
    let _ = servers::change(|list| list.set(server, noted));
}

/// A failed sign-in is an error, not a "not signed in".
fn unstored(err: &CredsError) -> Failure {
    Failure {
        code: 1,
        ..creds_error(err).into()
    }
}

fn show(code: &DeviceCode) {
    let mut user_code = out::clean(&code.user_code);
    // as the page and the link write it
    if user_code.len() == 8 && user_code.is_ascii() {
        user_code.insert(4, '-');
    }
    out::line(format!("Code     {user_code}"));
    out::line(format!("Open     {}", out::clean(&code.verification_uri)));
    let link = &code.verification_uri_complete;
    if let Some(width) = out::width()
        && let Ok(qr) = QrCode::with_error_correction_level(link, EcLevel::L)
    {
        let picture = qr.render::<Dense1x2>().build();
        let fits = |line: &str| line.chars().count() <= width.into();
        if picture.lines().all(fits) {
            for line in picture.lines() {
                out::line(format!("{PAPER}{line}\x1b[0m"));
            }
        }
    }
}

/// False when the server did not confirm it.
async fn sign_out(client: &tagave_api::Client) -> bool {
    let done = tokio::time::timeout(ANSWER, client.sign_out_current()).await;
    matches!(done, Ok(Ok(())))
}

/// Of every server. Here first, so that nothing is left on this machine
/// whatever the servers do.
pub fn logout() -> Result<(), Failure> {
    let stop = || Client::running().and_then(|daemon| daemon.map_or(Ok(()), Client::quit));
    // before the keychain, which may ask the person; tried again below
    let _ = stop();
    let held = servers::hold_login().map_err(|err| Failure::new(err.to_string()))?;
    let listed = servers::list();
    // without the list there may be others
    let mut confirmed = listed.is_ok();
    let listed = listed.unwrap_or_default();
    let mut all: Vec<Url> = listed.0.iter().map(|(server, _)| server.clone()).collect();
    all.extend(Config::load_server(&paths().config).filter(|server| !all.contains(server)));

    let mut deleted = Ok(());
    let mut clients = Vec::new();
    let mut notes = Vec::new();
    for server in all {
        let each = machine::load_each(&server);
        let gone = machine::delete_creds(&server);
        let note = listed.get(&server);
        let mut hidden = false;
        match each {
            Ok(each) => {
                let found = matches!(&each.file, Ok(Some(c)) if c.token.is_some());
                hidden = each.keychain.is_none()
                    && note.is_some_and(|n| n.keychain || (n == Note::default() && !found));
                confirmed &= !hidden
                    && each.file.is_ok()
                    && each.keychain.as_ref().is_none_or(Result::is_ok);
                let before = Replaced {
                    file: each.file.ok().flatten(),
                    keychain: each.keychain.and_then(Result::ok).flatten(),
                    unread: false,
                };
                for creds in before.sessions() {
                    clients.push(tagave_api::Client::new(server.clone(), creds));
                }
            }
            Err(_) => confirmed = false,
        }
        if gone.is_ok() {
            let left = note.filter(|_| hidden).map(|n| Note { file: false, ..n });
            notes.push((server.clone(), left));
        }
        deleted = deleted.and(gone);
    }
    let _ = servers::change(|list| {
        for (server, left) in &notes {
            list.set(server, *left);
        }
    });
    drop(held);
    // something may have started it again, with the credentials
    let stopped = stop();
    if !clients.is_empty() {
        // its last requests need the token
        wait_for_end();
        runtime()?.block_on(async {
            // all at once, so it takes no longer than one
            let mut answers = JoinSet::new();
            for client in clients {
                answers.spawn(async move { sign_out(&client).await });
            }
            while let Some(done) = answers.join_next().await {
                confirmed &= done.unwrap_or(false);
            }
        });
    }
    deleted.map_err(|err| match err {
        CredsError::Locked => Failure::new("Keychain locked: unlock it, then tagave logout"),
        err => Failure::new(err.to_string()),
    })?;
    out::line(if confirmed { "Signed out" } else { UNCONFIRMED });
    stopped
}

pub fn whoami(json: bool) -> Result<(), Failure> {
    let config = config()?;
    let server = config.server.ok_or_else(not_signed_in)?;
    let creds = machine::load_creds(&server).map_err(|err| creds_error(&err))?;
    if creds.token.is_none() {
        return Err(not_signed_in());
    }
    let client = tagave_api::Client::new(server.clone(), creds);
    let answers = async { tokio::try_join!(client.me(), client.libraries()) };
    let answers = runtime()?.block_on(answers);
    let (me, libraries) = answers.map_err(|err| api_error(&err))?;
    let library = libraries.iter().find(|library| match &config.library {
        Some(id) => library.id == *id,
        None => library.app == "music",
    });
    let server = server.origin().ascii_serialization();
    if json {
        let library = library.map(|library| json!({ "id": library.id, "name": library.name }));
        out::line(out::json(&json!({
            "server": server,
            "person": me.email,
            "library": library,
            "device": { "id": config.device_id, "name": config.name },
        })));
        return Ok(());
    }
    for (label, value) in [
        ("Server", server.as_str()),
        ("Person", &me.email),
        ("Library", library.map_or("none", |library| &library.name)),
        ("Device", &config.name),
    ] {
        out::line(format!("{label:<7}  {}", out::clean(value)));
    }
    Ok(())
}
