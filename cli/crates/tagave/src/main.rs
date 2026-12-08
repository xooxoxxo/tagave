//! tagave command line player.

mod cmd;

use clap::error::ErrorKind;
use clap::{Args, CommandFactory, Parser, Subcommand, ValueEnum};
use tagave::out::{self, Failure};
use tagave_proto::{Kind, SeekTo, VolTo};

#[derive(Parser)]
#[command(
    name = "tagave",
    version,
    about = "tagave player",
    disable_help_subcommand = true
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Cmd>,
}

#[derive(Subcommand)]
enum Cmd {
    /// Sign in
    Login {
        /// Server address
        url: Option<String>,
        /// Cloudflare Access client id
        #[arg(long, value_name = "ID")]
        access_client_id: Option<String>,
    },
    /// Sign out
    Logout,
    /// Server, person, library, device
    Whoami(Format),
    /// Play or resume
    Play {
        /// [album|artist|playlist|track] name
        name: Vec<String>,
        /// Random order
        #[arg(long)]
        shuffle: bool,
        #[command(flatten)]
        on: On,
        #[command(flatten)]
        which: Which,
    },
    /// Pause
    Pause(On),
    /// Play or pause
    Toggle(On),
    /// Stop
    Stop(On),
    /// Next track
    Next(On),
    /// Previous track
    Prev(On),
    /// Position
    Seek {
        /// 1:30, +10 or -10
        #[arg(allow_hyphen_values = true, value_parser = cmd::control::seek_to)]
        position: SeekTo,
        #[command(flatten)]
        on: On,
    },
    /// Volume
    Vol {
        /// 0-100, +5 or -5
        #[arg(allow_hyphen_values = true, value_parser = cmd::control::vol_to)]
        volume: VolTo,
        #[command(flatten)]
        on: On,
    },
    /// What plays
    Now(Format),
    /// The queue
    #[command(args_conflicts_with_subcommands = true, disable_help_subcommand = true)]
    Queue {
        #[command(subcommand)]
        edit: Option<QueueCmd>,
        #[command(flatten)]
        format: Format,
    },
    /// Search the library
    Search {
        /// Words
        #[arg(required = true)]
        words: Vec<String>,
        #[command(flatten)]
        kinds: Kinds,
        #[command(flatten)]
        format: Format,
    },
    /// Devices
    Devices(Format),
    /// Move the music to a device
    Send {
        /// Name or number
        #[arg(required = true)]
        device: Vec<String>,
    },
    /// Move the music to this terminal
    Here,
    /// Player events
    Events(Format),
    /// Settings
    #[command(disable_help_subcommand = true)]
    Config {
        #[command(subcommand)]
        command: ConfigCmd,
    },
    /// Audio outputs
    Outputs(Format),
    /// Run the player
    Daemon {
        /// In the background
        #[arg(long)]
        detach: bool,
    },
    /// Stop the player
    Quit,
    /// Start at login
    #[command(disable_help_subcommand = true)]
    Service {
        #[command(subcommand)]
        command: ServiceCmd,
    },
}

#[derive(Subcommand)]
enum QueueCmd {
    /// Add to the end
    Add(Added),
    /// Play next
    Next(Added),
    /// Remove
    Rm {
        /// Queue numbers
        #[arg(required = true, value_parser = clap::value_parser!(u32).range(1..))]
        n: Vec<u32>,
    },
    /// Move
    Mv {
        /// Queue number
        #[arg(value_parser = clap::value_parser!(u32).range(1..))]
        n: u32,
        /// New number
        #[arg(value_parser = clap::value_parser!(u32).range(1..))]
        to: u32,
    },
    /// Play an entry
    Jump {
        /// Queue number
        #[arg(value_parser = clap::value_parser!(u32).range(1..))]
        n: u32,
    },
    /// Remove all
    Clear,
}

#[derive(Args)]
struct Added {
    /// Kind
    kind: KindName,
    /// Name
    #[arg(required = true)]
    name: Vec<String>,
    #[command(flatten)]
    which: Which,
}

#[derive(Subcommand)]
enum ConfigCmd {
    /// Show a setting
    Get {
        /// Setting
        key: String,
        #[command(flatten)]
        format: Format,
    },
    /// Change a setting
    Set {
        /// Setting
        key: String,
        /// Value; none: default
        #[arg(allow_hyphen_values = true)]
        value: Option<String>,
    },
}

#[derive(Subcommand)]
enum ServiceCmd {
    /// Start at login
    Install {
        /// Show the file only
        #[arg(long)]
        dry_run: bool,
    },
    /// Do not start at login
    Remove,
}

#[derive(Args)]
struct Format {
    /// JSON output
    #[arg(long)]
    json: bool,
}

#[derive(Args)]
struct On {
    /// Device
    #[arg(long, value_name = "DEVICE")]
    on: Option<String>,
}

#[derive(Args)]
struct Which {
    /// Match number
    #[arg(
        long,
        value_name = "N",
        conflicts_with = "first",
        value_parser = clap::value_parser!(u32).range(1..=9)
    )]
    pick: Option<u32>,
    /// Best match
    #[arg(long)]
    first: bool,
}

#[derive(Args)]
#[group(multiple = false)]
struct Kinds {
    /// Albums only
    #[arg(long)]
    albums: bool,
    /// Artists only
    #[arg(long)]
    artists: bool,
    /// Tracks only
    #[arg(long)]
    tracks: bool,
    /// Playlists only
    #[arg(long)]
    playlists: bool,
}

#[derive(Clone, Copy, ValueEnum)]
enum KindName {
    Album,
    Artist,
    Playlist,
    Track,
}

impl From<KindName> for Kind {
    fn from(name: KindName) -> Self {
        match name {
            KindName::Album => Self::Album,
            KindName::Artist => Self::Artist,
            KindName::Playlist => Self::Playlist,
            KindName::Track => Self::Track,
        }
    }
}

fn main() {
    let done = match Cli::try_parse() {
        Ok(cli) => run(cli),
        Err(err) => usage(&err),
    };
    if let Err(failure) = done {
        if !failure.text.is_empty() {
            out::note(&failure.text);
        }
        std::process::exit(failure.code);
    }
}

fn run(cli: Cli) -> Result<(), Failure> {
    let Some(command) = cli.command else {
        // the now-playing screen needs a terminal for keys and for cells
        if tagave::ui::possible() {
            return tagave::ui::run();
        }
        out::line(Cli::command().render_help().to_string().trim_end());
        return Ok(());
    };
    match command {
        Cmd::Login {
            url,
            access_client_id,
        } => cmd::login::login(url, access_client_id),
        Cmd::Logout => cmd::login::logout(),
        Cmd::Whoami(format) => cmd::login::whoami(format.json),
        Cmd::Play {
            name,
            shuffle,
            on,
            which,
        } => cmd::play::play(name, shuffle, on.on, &which),
        Cmd::Pause(on) => cmd::control::pause(on.on),
        Cmd::Toggle(on) => cmd::control::toggle(on.on),
        Cmd::Stop(on) => cmd::control::stop(on.on),
        Cmd::Next(on) => cmd::control::next(on.on),
        Cmd::Prev(on) => cmd::control::previous(on.on),
        Cmd::Seek { position, on } => cmd::control::seek(position, on.on),
        Cmd::Vol { volume, on } => cmd::control::volume(volume, on.on),
        Cmd::Now(format) => cmd::control::now(format.json),
        Cmd::Queue { edit, format } => match edit {
            None => cmd::queue::list(format.json),
            Some(edit) => cmd::queue::edit(edit),
        },
        Cmd::Search {
            words,
            kinds,
            format,
        } => cmd::search::search(words, &kinds, format.json),
        Cmd::Devices(format) => cmd::devices::list(format.json),
        Cmd::Send { device } => cmd::devices::send(device.join(" ")),
        Cmd::Here => cmd::devices::here(),
        Cmd::Events(format) => cmd::events::events(format.json),
        Cmd::Config { command } => match command {
            ConfigCmd::Get { key, format } => cmd::config::get(key, format.json),
            ConfigCmd::Set { key, value } => cmd::config::set(key, value.unwrap_or_default()),
        },
        Cmd::Outputs(format) => cmd::config::outputs(format.json),
        Cmd::Daemon { detach } => cmd::service::daemon(detach),
        Cmd::Quit => cmd::service::quit(),
        Cmd::Service { command } => match command {
            ServiceCmd::Install { dry_run } => cmd::service::install(dry_run),
            ServiceCmd::Remove => cmd::service::remove(),
        },
    }
}

/// Help, the version, or what is wrong with the arguments in one line. clap
/// itself would exit with 2, which is for names here.
fn usage(err: &clap::Error) -> Result<(), Failure> {
    let text = err.render().to_string();
    match err.kind() {
        ErrorKind::DisplayHelp | ErrorKind::DisplayVersion => {
            out::line(text.trim_end());
            Ok(())
        }
        // `tagave config`
        ErrorKind::DisplayHelpOnMissingArgumentOrSubcommand => Err(Failure {
            code: 1,
            text: text.trim_end().into(),
        }),
        _ => {
            let what = text.split("\n\n").next().unwrap_or_default();
            let what = what.strip_prefix("error: ").unwrap_or(what);
            let words: Vec<_> = what.split_whitespace().collect();
            Err(Failure::new(words.join(" ")))
        }
    }
}
