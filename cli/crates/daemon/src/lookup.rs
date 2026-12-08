//! Looks a loose name up: albums, artists and tracks with the server's search,
//! playlists in the person's list.

use tagave_api::{AlbumHit, ApiError, ArtistHit, PlaylistSummary, SearchKind, TrackHit};
use tagave_proto::{Choice, ErrorBody, ErrorCode, FindArgs, ItemRef, Kind, ResolveData};

use crate::fold::{composed, fold, likeness, rank};
use crate::resolve::{Candidate, Decision, choices, decide, ordered};
use crate::session::Session;

/// The server's `KIND_LIMIT`: the most rows of one kind.
const PAGE: usize = 24;

/// A loose name, and what to do when it means several things.
pub(crate) struct Name {
    pub kind: Option<Kind>,
    pub words: String,
    pub pick: Option<u32>,
    pub first: bool,
}

impl Name {
    pub fn new(kind: Option<Kind>, query: &[String], pick: Option<u32>, first: bool) -> Self {
        Self {
            kind,
            words: composed(query.join(" ").trim()),
            pick,
            first,
        }
    }
}

impl From<FindArgs> for Name {
    fn from(args: FindArgs) -> Self {
        Self::new(args.kind, &args.query, None, false)
    }
}

/// What a name could mean. Never empty.
pub(crate) struct Matches {
    words: String,
    rows: Vec<Candidate>,
    /// More albums or tracks of this rank may have been left out.
    cut: Option<u8>,
}

impl Matches {
    fn decide(&self) -> Decision {
        match decide(&self.rows) {
            // the server cuts by `rank`, so another title as good may be missing
            Decision::Play(row) if self.cut.is_some_and(|cut| row.tier() >= cut) => {
                Decision::Ask(self.choices())
            }
            decision => decision,
        }
    }

    fn choices(&self) -> Vec<Choice> {
        let most = tagave_proto::MAX_CHOICES as usize;
        choices(ordered(self.rows.clone()), most)
    }

    pub fn resolved(&self) -> ResolveData {
        let (play, choices) = match self.decide() {
            Decision::Play(row) => (Some(row.choice(1)), Vec::new()),
            Decision::Ask(choices) => (None, choices),
        };
        ResolveData { play, choices }
    }

    /// The one to play. A `pick` that is not on the list plays nothing.
    pub fn one(&self, name: &Name) -> Result<ItemRef, ErrorBody> {
        let row = match (name.pick, name.first) {
            (Some(n), _) => self.choices().into_iter().find(|choice| choice.n == n),
            (None, true) => self.choices().into_iter().next(),
            (None, false) => self.resolved().play,
        };
        row.map(|choice| ItemRef::from(&choice))
            .ok_or_else(|| ErrorBody {
                choices: self.choices(),
                ..ErrorBody::new(
                    ErrorCode::Ambiguous,
                    format!("Several matches: {}", self.words),
                )
            })
    }
}

/// Where `play` looks: without a kind at albums, artists and playlists.
pub(crate) async fn matches(
    session: &Session,
    library: &str,
    name: &Name,
) -> Result<Result<Matches, ErrorBody>, ApiError> {
    let words = &name.words;
    let search = async |kind, wanted| match wanted {
        true => session.api.search(library, words, Some(kind)).await,
        false => Ok(Default::default()),
    };
    let wants = |kind| name.kind.is_none_or(|wanted| wanted == kind);
    let (albums, artists, tracks, mut playlists) = tokio::try_join!(
        search(SearchKind::Albums, wants(Kind::Album)),
        search(SearchKind::Artists, wants(Kind::Artist)),
        search(SearchKind::Tracks, name.kind == Some(Kind::Track)),
        playlists(session, name),
    )?;
    let (albums, artists, tracks) = (albums.albums, artists.artists, tracks.tracks);
    if name.kind.is_none() && words.encode_utf16().count() < 2 {
        // too short for the server's search: there is nothing to compare with
        playlists.retain(|list| rank(&list.name, words) == Some(0));
    }
    let cut_albums = albums.get(PAGE - 1..).and_then(<[_]>::last);
    let cut_tracks = tracks.get(PAGE - 1..).and_then(<[_]>::last);
    let cut = cut_albums.map(|album| album.rank);
    let cut = cut.or(cut_tracks.map(|track| track.rank));
    let rows = candidates(words, albums, artists, tracks, playlists);
    if rows.is_empty() {
        let message = format!("No match: {words}");
        return Ok(Err(ErrorBody::new(ErrorCode::NotFound, message)));
    }
    Ok(Ok(Matches {
        words: words.clone(),
        rows,
        cut,
    }))
}

/// Everything found, in the order `play` would list it. Without a kind that is
/// every kind, and albums and tracks count as much by their artist.
pub(crate) async fn search(
    session: &Session,
    library: &str,
    name: &Name,
) -> Result<Vec<Choice>, ApiError> {
    let kind = name.kind.and_then(|kind| match kind {
        Kind::Album => Some(SearchKind::Albums),
        Kind::Artist => Some(SearchKind::Artists),
        Kind::Track => Some(SearchKind::Tracks),
        Kind::Playlist => None,
    });
    let found = async {
        match name.kind {
            Some(Kind::Playlist) => Ok(Default::default()),
            _ => session.api.search(library, &name.words, kind).await,
        }
    };
    let (found, playlists) = tokio::try_join!(found, playlists(session, name))?;
    let mut rows = candidates(
        &name.words,
        found.albums,
        found.artists,
        found.tracks,
        playlists,
    );
    if name.kind.is_none() {
        for row in &mut rows {
            row.title_rank = None;
        }
    }
    Ok(choices(ordered(rows), usize::MAX))
}

async fn playlists(session: &Session, name: &Name) -> Result<Vec<PlaylistSummary>, ApiError> {
    if !matches!(name.kind, None | Some(Kind::Playlist)) {
        return Ok(Vec::new());
    }
    match session.api.playlists().await {
        // turned off on the server
        Err(ApiError::Http(409, _)) if name.kind.is_none() => Ok(Vec::new()),
        found => found,
    }
}

fn candidates(
    words: &str,
    albums: Vec<AlbumHit>,
    artists: Vec<ArtistHit>,
    tracks: Vec<TrackHit>,
    playlists: Vec<PlaylistSummary>,
) -> Vec<Candidate> {
    let text = |text: &Option<String>| fold(text.as_deref().unwrap_or_default());
    let looks = albums
        .iter()
        .map(|a| (text(&a.title), text(&a.artist), a.year));
    let album_looks: Vec<_> = looks.collect();
    let looks = tracks.iter().map(|t| (text(&t.title), text(&t.artist)));
    let track_looks: Vec<_> = looks.collect();
    let albums = albums.into_iter().zip(&album_looks).map(|(album, look)| {
        let artist = album.artist.unwrap_or_default();
        let tracks = album.track_count.map(|n| count(n, "track"));
        Candidate {
            likeness: likeness(&artist, words),
            title_rank: Some(album.title_rank),
            year: album.year,
            ..row(
                Kind::Album,
                Some(album.id),
                album.title,
                told_apart(artist, tracks, look, &album_looks),
                album.rank,
            )
        }
    });
    let artists = artists.into_iter().map(|artist| {
        let sub = count(artist.album_count, "album");
        row(Kind::Artist, artist.id, Some(artist.name), sub, artist.rank)
    });
    let tracks = tracks.into_iter().zip(&track_looks).map(|(track, look)| {
        let title_rank = match (track.rank, &track.title) {
            (0, _) => 0,
            (_, Some(title)) => rank(title, words).unwrap_or(6),
            (_, None) => 6,
        };
        let artist = track.artist.unwrap_or_default();
        let sub = told_apart(artist, track.album_title, look, &track_looks);
        Candidate {
            title_rank: Some(title_rank),
            ..row(Kind::Track, Some(track.id), track.title, sub, track.rank)
        }
    });
    let playlists = playlists.into_iter().filter_map(|list| {
        let rank = rank(&list.name, words)?;
        let sub = count(list.tracks, "track");
        Some(row(
            Kind::Playlist,
            Some(list.id),
            Some(list.name),
            sub,
            rank,
        ))
    });
    let rows = albums.chain(artists).chain(tracks).chain(playlists);
    rows.map(|row| Candidate {
        likeness: row.likeness.max(likeness(&row.title, words)),
        ..row
    })
    .collect()
}

/// The second column: the artist, and `more` when another row looks the same.
fn told_apart<T: PartialEq>(artist: String, more: Option<String>, look: &T, all: &[T]) -> String {
    match more {
        Some(more) if all.iter().filter(|other| *other == look).count() > 1 => {
            if artist.is_empty() {
                return more;
            }
            format!("{artist} · {more}")
        }
        _ => artist,
    }
}

fn row(kind: Kind, id: Option<String>, title: Option<String>, sub: String, rank: u8) -> Candidate {
    Candidate {
        kind,
        id,
        title: title.unwrap_or_else(|| "Untitled".into()),
        sub,
        year: None,
        rank,
        title_rank: None,
        likeness: 0,
    }
}

fn count(n: u32, what: &str) -> String {
    format!("{n} {what}{}", if n == 1 { "" } else { "s" })
}
