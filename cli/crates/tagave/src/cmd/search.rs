//! `search`.

use tagave::out::{self, Failure};
use tagave::pick;
use tagave_proto::{Command, FindArgs, Kind, SearchData};

use crate::Kinds;

pub fn search(words: Vec<String>, kinds: &Kinds, json: bool) -> Result<(), Failure> {
    let kind = match kinds {
        Kinds { albums: true, .. } => Some(Kind::Album),
        Kinds { artists: true, .. } => Some(Kind::Artist),
        Kinds { tracks: true, .. } => Some(Kind::Track),
        Kinds {
            playlists: true, ..
        } => Some(Kind::Playlist),
        _ => None,
    };
    let none = format!("No match: {}", out::clean(&words.join(" ")));
    let command = Command::Search(FindArgs { kind, query: words });
    super::show(&command, json, |found: SearchData| {
        if found.results.is_empty() {
            out::note(none);
        }
        pick::list(&found.results, out::width())
    })
}
