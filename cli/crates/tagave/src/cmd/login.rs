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
use tagave_proto::{Command, ConfigSetArgs, Empty, ErrorBody, ErrorCode};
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
/// A failed login put the sign-in from before back, but not in the file it
/// was in: `tagave-api` saves to the keychain when there is one.
const OLD_MOVED: &str = "Earlier sign-in: now in the keychain, not in \
     ~/.config/tagave/credentials: if the player cannot read it, tagave quit, \
     then tagave login";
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
    let note = servers::list().ok().and_then(|list| list.get(&server));
    unreachable_for_the_player(&stored, note)?;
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
    let token = |creds: &Creds| creds.token.as_ref().map(|token| token.expose().to_owned());
    let mut ended = !replaced.unread;
    if replaced.creds.token.is_some() && token(&replaced.creds) != token(&creds) {
        let old = Creds {
            token: replaced.creds.token,
            access: creds.access,
        };
        ended &= rt.block_on(sign_out(&tagave_api::Client::new(server, old)));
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
    /// The one this machine read.
    creds: Creds,
    /// Another one, which could not be read, was replaced too.
    unread: bool,
}

/// Stores the new sign-in in place of the one stored now, and has the
/// daemon use it. What is stored now is read again here, as another
/// terminal may have signed in while this one waited for the code to be
/// approved. One login at a time reads, compares and stores; not while the
/// daemon reads the credentials, which can wait for a keychain prompt.
fn replace(server: &Url, creds: &Creds) -> Result<(Storage, Replaced), Failure> {
    let held = hold_login()?;
    let before = read(server)?;
    let note = servers::list().ok().and_then(|list| list.get(server));
    unreachable_for_the_player(&before, note)?;
    // a token in the keychain and one in the file: only the file's is read,
    // and saving to the keychain overwrites the other one
    let two = note.is_some_and(|note| note.keychain && note.file);
    let unread = two && machine::has_keychain();
    let (storage, noted) = store(server, creds)?;
    drop(held);
    use_it(server).inspect_err(|_| undo(server, creds, &before, noted))?;
    Ok((
        storage,
        Replaced {
            creds: before,
            unread,
        },
    ))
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

fn read(server: &Url) -> Result<Creds, Failure> {
    match machine::load_creds(server) {
        Err(CredsError::Damaged) => Ok(Creds::default()),
        before => before.map_err(|err| unstored(&err)),
    }
}

/// A daemon runs, perhaps without the keychain (started over ssh), and its
/// sign-in may be in the file. Saving to the keychain takes the file's
/// away, and nothing here can write it back there: when the daemon cannot
/// read the keychain, it would be left with no sign-in at all. So the login
/// stops before anything is stored. (`tagave-api` saves where this machine
/// can now, never to a store that is asked for.)
fn unreachable_for_the_player(stored: &Creds, note: Option<Note>) -> Result<(), Failure> {
    let in_file = note.is_none_or(|note| note.file);
    if stored.token.is_none() || !in_file || !machine::has_keychain() {
        return Ok(());
    }
    if Client::running()?.is_none() {
        // the daemon this starts has this keychain
        return Ok(());
    }
    Err(Failure::new(
        "The player that runs may not reach the keychain, and its sign-in is in \
         ~/.config/tagave/credentials: tagave quit, then tagave login",
    ))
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

/// Stores the sign-in. Returns where, and the servers note from before.
/// After an error this machine has the one from before.
fn store(server: &Url, creds: &Creds) -> Result<(Storage, Option<Note>), Failure> {
    // before the token, so that `logout` finds it whatever happens here
    let place = match machine::has_keychain() {
        true => Storage::Keychain,
        false => Storage::File,
    };
    let mut noted = None;
    let listed = servers::change(|list| {
        noted = list.get(server);
        list.set(server, Some(Note::with(noted, place)));
    });
    listed.map_err(|err| {
        let list = paths().servers;
        Failure::new(format!("{}: {err}", list.display()))
    })?;
    let note = |note| {
        let _ = servers::change(|list| list.set(server, note));
    };
    let storage = machine::save_creds(server, creds).map_err(|err| {
        note(noted);
        unstored(&err)
    })?;
    note(Some(match storage {
        // this cleared the file's
        Storage::Keychain => Note::KEYCHAIN,
        Storage::File => Note::with(noted, storage),
    }));
    Ok((storage, noted))
}

/// Has the daemon read the stored sign-in, and checks that it can use it.
fn use_it(server: &Url) -> Result<(), Failure> {
    // also when it is the same: the daemon then reads the credentials again
    let set = Command::ConfigSet(ConfigSetArgs {
        key: "server".into(),
        value: server.to_string(),
    });
    let mut daemon = Client::connect()?;
    daemon.call(&set)?;
    // its status needs a session, made from the credentials it reads now:
    // one it cannot read (a keychain it cannot reach, started over ssh) is
    // said here, not at the next command
    let status = Command::Status(Empty {});
    daemon.call(&status).map_err(|why| {
        let why = why.message;
        Failure::new(format!("The player cannot use this sign-in: {why}"))
    })?;
    Ok(())
}

/// Puts back the sign-in from before, unless another login stored its own
/// meanwhile. It goes where this machine saves now: when that is not where
/// it came from (no player answered the check, and the one started failed),
/// the person is told, and the note says where it is.
fn undo(server: &Url, creds: &Creds, before: &Creds, noted: Option<Note>) {
    // the new sign-in is ended next, and this one may not be stored here
    let lost = || out::note(OLD_LOST);
    let Ok(_held) = servers::hold_login() else {
        return lost();
    };
    let Ok(now) = machine::load_creds(server) else {
        return lost();
    };
    if now.token != creds.token {
        // another login stored its own, and ended the one from before
        return;
    }
    if before.token.is_none() {
        if machine::delete_creds(server).is_ok() {
            let _ = servers::change(|list| list.set(server, noted));
        }
        return;
    }
    let Ok(storage) = machine::save_creds(server, before) else {
        return lost();
    };
    // where it is now, which `logout` reads
    let note = match storage {
        // this cleared the file's
        Storage::Keychain => Note::KEYCHAIN,
        Storage::File => Note::with(noted, storage),
    };
    let _ = servers::change(|list| list.set(server, Some(note)));
    if storage == Storage::Keychain && noted.is_none_or(|noted| noted.file) {
        out::note(OLD_MOVED);
    }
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
        let stored = machine::load_creds(&server);
        let gone = machine::delete_creds(&server);
        let found = !matches!(&stored, Ok(creds) if creds.token.is_none());
        let keychain = machine::has_keychain();
        // one token may be in a keychain that cannot be reached from here
        let note = listed.get(&server);
        let hidden = match note {
            Some(note) if note == Note::default() => !keychain && !found,
            Some(note) => !keychain && note.keychain,
            None => false,
        };
        // with two tokens only the file's was read
        let two = note.is_some_and(|note| note.keychain && note.file);
        confirmed &= stored.is_ok() && !hidden && !two;
        if gone.is_ok() {
            let left = note.filter(|_| hidden).map(|note| Note {
                file: false,
                ..note
            });
            notes.push((server.clone(), left));
        }
        deleted = deleted.and(gone);
        if let Ok(creds) = stored
            && found
        {
            clients.push(tagave_api::Client::new(server, creds));
        }
    }
    let _ = servers::change(|list| {
        for (server, left) in &notes {
            list.set(server, *left);
        }
    });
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
