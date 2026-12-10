//! What an exact item (an album, artist, playlist or track) plays.

use tagave_api::{ApiError, ArtistRef, ContextKind, QueueContext, QueueTrack};
use tagave_proto::{ItemRef, Kind};

use crate::random;
use crate::session::Session;

pub(crate) struct Found {
    pub tracks: Vec<QueueTrack>,
    /// The server's cap left some out.
    pub truncated: bool,
}

impl Found {
    /// What the queue says it came from.
    pub fn context(&self, item: &ItemRef) -> Option<QueueContext> {
        let first = self.tracks.first()?;
        let (kind, id, name) = match item.kind {
            // it plays with the rest of its album
            Kind::Track => (ContextKind::Album, &first.album_id, &first.track.album),
            Kind::Album => (ContextKind::Album, item.id.as_ref()?, &item.title),
            Kind::Artist => (ContextKind::Artist, item.id.as_ref()?, &item.title),
            Kind::Playlist => (ContextKind::Playlist, item.id.as_ref()?, &item.title),
        };
        // the server's limits
        (1..=64).contains(&id.len()).then(|| QueueContext {
            kind,
            id: id.clone(),
            name: name.chars().take(250).collect(),
        })
    }
}

/// `with_rest`: a track brings the rest of its album along.
pub(crate) async fn find(
    session: &Session,
    library: &str,
    item: &ItemRef,
    shuffle: bool,
    with_rest: bool,
) -> Result<Found, ApiError> {
    let api = &session.api;
    let id = match (&item.id, item.kind) {
        (None, Kind::Artist) => {
            let artist = ArtistRef::Name(item.title.clone());
            return artist_tracks(session, library, &artist, shuffle).await;
        }
        (Some(id), _) if id_fits(id) => id,
        _ => return Err(ApiError::Http(404, "no such id".into())),
    };
    let mut tracks = match item.kind {
        Kind::Artist => {
            return artist_tracks(session, library, &ArtistRef::Id(id.clone()), shuffle).await;
        }
        Kind::Album => api.album_queue(id).await?.tracks,
        Kind::Playlist => {
            let items = api.playlist(id).await?.items;
            let ids = items.into_iter().filter_map(|item| item.local_track_id);
            api.tracks(&ids.collect::<Vec<_>>()).await?
        }
        Kind::Track => {
            let track = api.tracks(std::slice::from_ref(id)).await?;
            match track.first() {
                Some(found) if with_rest => {
                    let album = api.album_queue(&found.album_id).await?.tracks;
                    let at = album.iter().position(|t| t.track.local_track_id == *id);
                    at.map_or(track, |at| album[at..].to_vec())
                }
                _ => track,
            }
        }
    };
    if shuffle {
        // the track that was asked for stays first
        let first = usize::from(item.kind == Kind::Track).min(tracks.len());
        random::shuffle(&mut tracks[first..]);
    }
    Ok(Found {
        tracks,
        truncated: false,
    })
}

async fn artist_tracks(
    session: &Session,
    library: &str,
    artist: &ArtistRef,
    shuffle: bool,
) -> Result<Found, ApiError> {
    let found = session.api.artist_queue(library, artist, shuffle).await?;
    Ok(Found {
        tracks: found.tracks,
        truncated: found.truncated,
    })
}

/// It becomes one part of the request's path: `.` and `..` would change it.
fn id_fits(id: &str) -> bool {
    id.len() <= 256 && !matches!(id, "." | "..") && !id.chars().any(char::is_control)
}
