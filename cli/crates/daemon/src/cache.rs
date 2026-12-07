//! Transcoded tracks, downloaded whole: a transcode takes no ranges, so it
//! plays from a file.
//!
//! A file's name is built from the track's id, which must be a UUID, and its
//! length. Nothing else the server sends becomes part of a path.

use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime};

use tagave_api::{ApiError, Client, PlayerTrack, StreamFormat};
use tokio::time::timeout;

use crate::errors::{Verdict, verdict};
use crate::fetch::Tuning;
use crate::random;

const KBPS: u16 = 320;
/// More than 12 hours at 320 kbps. A longer answer is not a track.
const MAX_FILE: u64 = 2_000_000_000;

#[derive(Clone, Debug)]
pub(crate) struct Cache {
    folder: PathBuf,
}

impl Cache {
    /// Removes what an earlier daemon left half downloaded. Only the daemon
    /// that holds the socket may call this.
    pub fn new(folder: &Path) -> Self {
        for (path, _, _) in files(folder, "part") {
            let _ = fs::remove_file(path);
        }
        Self {
            folder: folder.into(),
        }
    }

    fn path(&self, track: &PlayerTrack) -> Option<PathBuf> {
        let id = &track.local_track_id;
        let length = track.duration_ms.unwrap_or(0);
        is_uuid(id).then(|| self.folder.join(format!("{id}-{length}.opus")))
    }

    /// The track as Opus, from the cache or the server. `max` is the most the
    /// folder may hold; this track stays even when it is larger.
    pub async fn opus(
        &self,
        client: &Client,
        track: &PlayerTrack,
        max: u64,
        tuning: Tuning,
    ) -> Result<File, ApiError> {
        let path = self
            .path(track)
            .ok_or_else(|| ApiError::Http(404, "not a track id".into()))?;
        if let Ok(file) = open(&path) {
            // the oldest files go first: this one is used now
            let _ = file.set_modified(SystemTime::now());
            return Ok(file);
        }
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&self.folder)
            .map_err(disk)?;
        let part = Part(self.folder.join(format!("{}.part", random::uuid())));
        let id = &track.local_track_id;
        let mut progress = Instant::now();
        let mut tries = 0;
        while let Err(err) = download(client, id, &part.0, tuning, &mut progress).await {
            if verdict(&err) != Verdict::Retry || !tuning.again(&mut tries, progress).await {
                return Err(err);
            }
        }
        fs::rename(&part.0, &path).map_err(disk)?;
        self.trim(max, &path);
        open(&path).map_err(disk)
    }

    /// Removes the oldest files until the rest fit in `max`.
    fn trim(&self, max: u64, keep: &Path) {
        let mut files = files(&self.folder, "opus");
        files.sort_by_key(|(_, modified, _)| *modified);
        let mut total: u64 = files.iter().map(|(_, _, size)| size).sum();
        for (path, _, size) in files {
            if total <= max {
                return;
            }
            // one that plays stays readable: its file is open
            if path != keep && fs::remove_file(&path).is_ok() {
                total -= size;
            }
        }
    }
}

/// A file that is removed unless it was renamed.
struct Part(PathBuf);

impl Drop for Part {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

async fn download(
    client: &Client,
    track_id: &str,
    part: &Path,
    tuning: Tuning,
    progress: &mut Instant,
) -> Result<(), ApiError> {
    let quiet = || ApiError::Net("the audio stopped coming".into());
    let _ = fs::remove_file(part);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(part)
        .map_err(disk)?;
    let format = StreamFormat::Opus { max_kbps: KBPS };
    // a transcode may need a while to start
    let request = client.stream(track_id, format, None);
    let mut response = timeout(tuning.give_up, request)
        .await
        .map_err(|_| quiet())??;
    let mut size = 0;
    loop {
        let chunk = match timeout(tuning.stall, response.chunk()).await {
            Ok(Ok(Some(chunk))) => chunk,
            Ok(Ok(None)) if size > 0 => return Ok(()),
            _ => return Err(quiet()),
        };
        *progress = Instant::now();
        size += chunk.len() as u64;
        if size > MAX_FILE {
            return Err(ApiError::Http(416, "the track is too long".into()));
        }
        file.write_all(&chunk).map_err(disk)?;
    }
}

/// A full disk and the like: no track will play until it is fixed.
fn disk(err: io::Error) -> ApiError {
    ApiError::Http(0, format!("The cache folder failed: {err}"))
}

fn open(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
}

/// The folder's files that end in `extension`: path, last use, size.
fn files(folder: &Path, extension: &str) -> Vec<(PathBuf, SystemTime, u64)> {
    let entries = fs::read_dir(folder).into_iter().flatten().flatten();
    let files = entries.filter_map(|entry| {
        let path = entry.path();
        let meta = entry.metadata().ok().filter(fs::Metadata::is_file)?;
        let ours = path.extension().is_some_and(|found| found == extension);
        ours.then_some((path, meta.modified().ok()?, meta.len()))
    });
    files.collect()
}

fn is_uuid(id: &str) -> bool {
    let dash = |i| matches!(i, 8 | 13 | 18 | 23);
    let fits = |(i, b): (usize, u8)| {
        if dash(i) {
            b == b'-'
        } else {
            b.is_ascii_hexdigit()
        }
    };
    id.len() == 36 && id.bytes().enumerate().all(fits)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_uuid_names_a_file() {
        assert!(is_uuid("0199a000-0000-7000-8000-000000000001"));
        for id in [
            "",
            "..",
            "../../../../etc/passwd",
            "0199a000-0000-7000-8000-00000000000/",
            "0199a000/0000-7000-8000-000000000001",
            "0199a000-0000-7000-8000-0000000000011",
        ] {
            assert!(!is_uuid(id), "{id}");
        }
    }
}
