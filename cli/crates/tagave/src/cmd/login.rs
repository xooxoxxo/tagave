//! `login`, `logout` and `whoami`. They ask the server themselves.

use std::time::Duration;

use qrcode::render::unicode::Dense1x2;
use qrcode::{EcLevel, QrCode};
use serde_json::json;
use tagave::client::Client;
use tagave::out::{self, Failure, Waiting};
use tagave::{machine, secret};
use tagave_api::{ApiError, Creds, CredsError, DeviceCode, LoginError, Storage, device_login};
use tagave_daemon::{Config, api_error, creds_error, paths};
use tagave_proto::{Command, ConfigSetArgs, ErrorBody, ErrorCode};
use tokio::runtime::Runtime;

/// How long the server may take to sign this terminal out.
const SIGN_OUT: Duration = Duration::from_secs(10);
const UNCONFIRMED: &str = "Server sign-out not confirmed: Settings › Security › Terminals";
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
    let stored = match machine::load_creds(&server) {
        Err(CredsError::Damaged) => Creds::default(),
        stored => stored.map_err(|err| unstored(&err))?,
    };
    let access = match access_id {
        Some(id) => Some((id, secret::read("Access client secret")?)),
        None => stored.access,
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
    let storage = machine::save_creds(&server, &creds).map_err(|err| {
        // nobody has this sign-in now
        rt.block_on(sign_out(&client));
        unstored(&err)
    })?;
    // also when it is the same: the daemon then reads the credentials again
    Client::connect()?.call(&Command::ConfigSet(ConfigSetArgs {
        key: "server".into(),
        value: server.into(),
    }))?;
    let me = rt.block_on(client.me()).map_err(|err| api_error(&err))?;
    out::line(format!(
        "Signed in as {} · this terminal is \"{}\"",
        out::clean(&me.email),
        out::clean(&config.name)
    ));
    if storage == Storage::File {
        out::line("Credentials: ~/.config/tagave/credentials");
    }
    Ok(())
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
    let done = tokio::time::timeout(SIGN_OUT, client.sign_out_current()).await;
    matches!(done, Ok(Ok(())))
}

/// Here first, so that nothing is left on this machine whatever the server
/// does.
pub fn logout() -> Result<(), Failure> {
    let config = config()?;
    let server = config.server.as_ref();
    let stored = server.map_or(Ok(Creds::default()), machine::load_creds);
    let stopped = Client::running().and_then(|daemon| daemon.map_or(Ok(()), Client::quit));
    let deleted = server.map_or(Ok(()), machine::delete_creds);
    let confirmed = match (server, stored) {
        (_, Err(_)) => false,
        (Some(server), Ok(creds)) if creds.token.is_some() => {
            let client = tagave_api::Client::new(server.clone(), creds);
            runtime()?.block_on(sign_out(&client))
        }
        // there was nothing to sign out
        _ => true,
    };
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
