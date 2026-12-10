//! Server answers, copied by hand from the route code on feat/cli-server
//! (f91833c6): each names the file that builds it. Ids and names are made up.

use serde_json::{Value, json};

pub const TRACK: &str = "0199a000-0000-7000-8000-000000000001";
pub const ALBUM: &str = "0199a000-0000-7000-8000-0000000000a1";
pub const ARTIST: &str = "0199a000-0000-7000-8000-0000000000b1";
pub const LIBRARY: &str = "0199a000-0000-7000-8000-0000000000c1";

/// middleware/errorHandler.ts, `ApiError.toJSON`.
pub fn problem(status: u16, title: &str, detail: &str) -> Value {
    json!({ "title": title, "status": status, "detail": detail })
}

/// routes/core/auth.ts `GET /me`, shared/auth.ts `sessionUserSchema`.
pub fn me() -> Value {
    json!({ "user": { "id": "0199a000-0000-7000-8000-0000000000d1", "email": "ada@example.com",
        "displayName": "Ada", "role": "listener", "createdAt": "2026-01-02T03:04:05.000Z" } })
}

/// routes/music/librarySettings.ts `GET /`.
pub fn libraries() -> Value {
    json!({ "data": [{ "id": LIBRARY, "ownerUserId": "0199a000-0000-7000-8000-0000000000d1", "name": "Music",
        "settings": {}, "app": "music", "createdAt": "2026-01-02T03:04:05.000Z", "updatedAt": "2026-01-02T03:04:05.000Z" }] })
}

/// routes/core/health.ts `GET /version`.
pub fn version() -> Value {
    json!({ "version": "0.28.0", "sha": null, "builtAt": null, "buildSource": "unknown",
        "nodeVersion": "v22.0.0", "environment": "production" })
}

/// lib/player.ts `capabilitiesOf`, `NOT_INSTALLED`.
pub fn capabilities_no_player() -> Value {
    json!({ "player": { "installed": false, "managed": null, "backend": null, "version": null,
        "reachable": false, "error": null }, "sonicSimilarity": false })
}

/// lib/player.ts `capabilitiesOf`, a bundled Navidrome that answers.
pub fn capabilities() -> Value {
    json!({ "player": { "installed": true, "managed": "bundled", "backend": "navidrome", "version": "0.58.0",
        "reachable": true, "error": null }, "sonicSimilarity": false })
}

/// routes/core/search.ts for "miles davis": an album found by its exact artist
/// credit (rank 1, title tier 6), a credited artist and one known from tags.
pub fn search() -> Value {
    json!({
        "albums": [{ "id": ALBUM, "title": "Kind of Blue", "artist": "Miles Davis", "year": 1959,
            "state": "matched", "trackCount": 5, "rank": 1, "titleRank": 6 }],
        "artists": [
            { "id": ARTIST, "name": "Miles Davis", "albumCount": 12, "rank": 0 },
            { "id": null, "name": "Miles Davis Tribute", "albumCount": 1, "rank": 1 },
        ],
        "tracks": [{ "id": TRACK, "title": null, "albumId": ALBUM, "albumTitle": "Kind of Blue",
            "artist": "Miles Davis", "rank": 1 }],
        "credits": [{ "kind": "person", "artistId": ARTIST, "placeMbid": null, "name": "Miles Davis",
            "roleGroups": ["performance"], "albumCount": 12 }],
    })
}

/// shared/player.ts `PlayerQueueTrack`.
fn player_track() -> Value {
    json!({ "localTrackId": TRACK, "discNo": 1, "trackNo": 1, "title": "So What", "artist": "Miles Davis",
        "album": "Kind of Blue", "albumArtist": "Miles Davis", "durationMs": 562000, "container": "flac",
        "codec": "FLAC", "lossless": true, "mime": "audio/flac", "available": true, "reason": null })
}

/// shared/player.ts `PlayerQueueView` (`GET /player/albums/:id/queue`).
pub fn album_queue() -> Value {
    json!({ "albumId": ALBUM, "album": "Kind of Blue", "albumArtist": "Miles Davis",
        "artists": [{ "id": ARTIST, "name": "Miles Davis" }], "coverUrl": format!("/api/v1/images/album/{ALBUM}"),
        "year": 1959, "tracks": [player_track()], "scanRequested": false, "scan": null, "skippedOffline": 0 })
}

/// lib/playQueue.ts `queueTracks`: the track with its album's fields.
pub fn queue_track() -> Value {
    let mut track = player_track();
    track["albumId"] = json!(ALBUM);
    track["coverUrl"] = json!(format!("/api/v1/images/album/{ALBUM}"));
    track["artists"] = json!([{ "id": ARTIST, "name": "Miles Davis" }]);
    track["year"] = json!(1959);
    track
}

/// lib/playQueue.ts `readQueue`.
pub fn queue() -> Value {
    let mut entry = queue_track();
    entry["origin"] = json!("context");
    json!({ "items": [entry], "context": { "kind": "album", "id": ALBUM, "name": "Kind of Blue" }, "index": 0,
        "positionMs": 90000, "deviceId": "desk-0001", "revision": 7, "updatedAt": "2026-12-06T10:00:00.000Z" })
}

/// lib/playQueue.ts `EMPTY`.
pub fn queue_empty() -> Value {
    json!({ "items": [], "context": null, "index": -1, "positionMs": 0, "deviceId": null, "revision": 0, "updatedAt": null })
}

/// shared/playlists.ts `PlaylistSummary`.
pub fn playlist_summary() -> Value {
    json!({ "id": "p1", "name": "Late", "tracks": 2, "durationMs": 600000, "covers": [],
        "updatedAt": "2026-12-06T10:00:00.000Z", "mine": true, "collaborative": false })
}

/// shared/playlists.ts `PlaylistView`, with one Missing row.
pub fn playlist() -> Value {
    let mut list = playlist_summary();
    list["owner"] = json!({ "id": "u1", "name": "Ada" });
    list["collaborators"] = json!([]);
    list["items"] = json!([
        { "id": "i1", "localTrackId": TRACK, "albumId": ALBUM, "title": "So What", "artist": "Miles Davis",
          "album": "Kind of Blue", "coverUrl": null, "durationMs": 562000, "elsewhere": null,
          "addedBy": null, "removable": true, "artistLink": null },
        { "id": "i2", "localTrackId": null, "albumId": null, "title": "Gone", "artist": null, "album": null,
          "coverUrl": null, "durationMs": null, "elsewhere": null, "addedBy": null, "removable": true, "artistLink": null },
    ]);
    list
}

/// routes/extensions/dj.ts `GET /me/dj/tracks`, shared/dj.ts `DjTrackInfo`.
pub fn dj_track(id: &str) -> Value {
    json!({ "localTrackId": id, "bpm": 136.125, "bpmConfidence": 0.8, "firstBeatMs": 120, "trimStartMs": 40,
        "trimEndMs": 561000, "durationMs": 562000, "albumKey": ALBUM, "trackNo": 1, "discNo": 1,
        "lufsIntegrated": -14.2, "truePeakDbtp": -0.5, "camelotKey": "8A", "musicalKey": "A minor", "analysisPending": false })
}
