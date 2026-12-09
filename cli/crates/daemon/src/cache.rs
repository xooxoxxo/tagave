//! The cache folder. Transcoded tracks, downloaded whole: a transcode takes no
//! ranges, so it plays from a file. Covers are there too (`covers`).
//!
//! A file's name is built from the track's id, which must be a UUID, a hash
//! of the server's origin, as every sign-in shares the folder and two servers
//! can share track ids, and a hash of the original's length, ETag and time,
//! so a replaced file is transcoded again. Nothing the server sends becomes
//! part of a path as it is.

use std::fs::{self, DirBuilder, File, OpenOptions};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use tagave_api::{ApiError, Client, StreamFormat};
use tokio::time::timeout;

use crate::errors::{Verdict, verdict};
use crate::fetch::{Meta, Streams, Tuning};
use crate::random;

const KBPS: u16 = 320;
/// How long the server may take to answer when there is a cached transcode.
const AWAY: Duration = Duration::from_secs(3);
/// More than 12 hours at 320 kbps. A longer answer is not a track.
const MAX_FILE: u64 = 2_000_000_000;
/// The most that covers take, in a large cache.
const COVERS: u64 = 32 << 20;

#[derive(Clone, Debug)]
pub(crate) struct Cache {
    folder: PathBuf,
    /// This machine's (`paths::host`): machines that share a home folder
    /// share the cache, and each one's half downloads are its own.
    host: String,
}

impl Cache {
    /// Removes what an earlier daemon on this machine left half
    /// downloaded. Only the daemon that holds the socket may call this.
    pub fn new(folder: &Path) -> Self {
        let cache = Self::at(folder);
        let ours = format!("{}-", cache.host);
        for (path, _, _) in files(folder, "part") {
            let name = path.file_name().and_then(|name| name.to_str());
            if name.is_some_and(|name| name.starts_with(&ours)) {
                let _ = fs::remove_file(path);
            }
        }
        cache
    }

    pub fn at(folder: &Path) -> Self {
        Self {
            folder: folder.into(),
            host: crate::paths::host(),
        }
    }

    pub fn file(&self, name: &str) -> PathBuf {
        self.folder.join(name)
    }

    /// How long ago a file was written; `None` when it is not there.
    pub fn age(path: &Path) -> Option<Duration> {
        let modified = fs::symlink_metadata(path).ok()?.modified().ok()?;
        // a time in the future is no reason to keep it
        Some(modified.elapsed().unwrap_or(Duration::MAX))
    }

    fn part(&self) -> Result<Part, ApiError> {
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&self.folder)
            .map_err(disk)?;
        let name = format!("{}-{}.part", self.host, random::uuid());
        Ok(Part(self.file(&name)))
    }

    /// Where the transcode of this track belongs. Asks the server for one
    /// byte of the original, to see which file it is now. While the server is
    /// away, the newest transcode in the cache will do. `None` when nothing
    /// tells which file it is (no length, no ETag, no time): its transcode
    /// is neither taken from the cache nor kept there.
    pub async fn path(
        &self,
        client: &Client,
        streams: &Streams,
        track_id: &str,
        tuning: Tuning,
    ) -> Result<Option<PathBuf>, ApiError> {
        if !is_uuid(track_id) {
            return Err(ApiError::Http(404, "not a track id".into()));
        }
        let ours = format!("{track_id}-{:016x}-", origin(client));
        let cached = self.newest(&ours);
        let patience = match cached {
            Some(_) => tuning.give_up.min(AWAY),
            None => tuning.give_up,
        };
        let start = Instant::now();
        let mut tries = 0;
        let response = loop {
            let _one = streams.one().await;
            let request = client.stream(track_id, StreamFormat::Original, Some((0, Some(0))));
            let err = match timeout(patience, request).await {
                Ok(Ok(response)) => break response,
                Ok(Err(err)) => err,
                Err(_) => quiet(),
            };
            if let Some(cached) = cached.as_ref().filter(|_| verdict(&err) == Verdict::Retry) {
                return Ok(Some(cached.clone()));
            }
            if verdict(&err) != Verdict::Retry || !tuning.again(&mut tries, start).await {
                return Err(err);
            }
        };
        let mut hash = DefaultHasher::new();
        match Meta::of(&response, 0) {
            // as it always was, so the files in a cache stay found
            Some(file) => Some(file).hash(&mut hash),
            // the whole file, without a length: the tags still tell versions apart
            None => match Meta::tags(&response) {
                (None, None) => return Ok(None),
                tags => tags.hash(&mut hash),
            },
        }
        let name = format!("{ours}{:016x}.opus", hash.finish());
        Ok(Some(self.folder.join(name)))
    }

    /// The newest transcode whose name starts with `prefix`: the track's
    /// id and the server's origin.
    fn newest(&self, prefix: &str) -> Option<PathBuf> {
        let ours = |path: &Path| {
            let name = path.file_name().and_then(|name| name.to_str());
            name.is_some_and(|name| name.starts_with(prefix))
        };
        let files = files(&self.folder, "opus").into_iter();
        let newest = files
            .filter(|(path, _, _)| ours(path))
            .max_by_key(|(_, modified, _)| *modified);
        newest.map(|(path, _, _)| path)
    }

    pub fn get(&self, path: &Path) -> Option<File> {
        let file = open(path).ok()?;
        // the oldest files go first: this one is used now
        let _ = file.set_modified(SystemTime::now());
        Some(file)
    }

    /// Downloads a transcode. `None` when it broke off midway: the next try
    /// starts from its first byte again.
    pub async fn download(
        &self,
        client: &Client,
        streams: &Streams,
        track_id: &str,
        tuning: Tuning,
    ) -> Result<Option<Part>, ApiError> {
        let part = self.part()?;
        let start = Instant::now();
        let mut tries = 0;
        loop {
            let _one = streams.one().await;
            let (size, result) = fetch(client, track_id, &part.0, tuning).await;
            match result {
                Ok(()) => return Ok(Some(part)),
                Err(err) if verdict(&err) != Verdict::Retry => return Err(err),
                Err(_) if size > 0 => return Ok(None),
                Err(err) if !tuning.again(&mut tries, start).await => return Err(err),
                Err(_) => {}
            }
        }
    }

    /// Keeps a download. `max` is the most the folder may hold; this file
    /// stays even when it is larger.
    pub fn keep(&self, part: &Part, path: &Path, max: u64) -> Result<(), ApiError> {
        fs::rename(&part.0, path).map_err(disk)?;
        self.trim(max, path);
        Ok(())
    }

    /// The same for a cover. False when it is larger than the covers' share.
    pub fn keep_cover(&self, image: &[u8], path: &Path, max: u64) -> Result<bool, ApiError> {
        if image.len() as u64 > share(max) {
            return Ok(false);
        }
        let part = self.part()?;
        let written = create(&part.0).and_then(|mut file| file.write_all(image));
        written
            .and_then(|()| fs::rename(&part.0, path))
            .map_err(disk)?;
        self.trim(max, path);
        Ok(true)
    }

    /// Removes the oldest covers until the rest fit in their share, then the
    /// oldest audio until the folder fits in `max`. `keep` and the newest
    /// audio stay.
    fn trim(&self, max: u64, keep: &Path) {
        let mut covers = files(&self.folder, "jpg");
        let covers = remove_oldest(&mut covers, share(max), |path| path != keep);
        let mut audio = files(&self.folder, "opus");
        let newest = audio.iter().max_by_key(|(_, modified, _)| *modified);
        let newest = newest.map(|(path, _, _)| path.clone());
        // one that plays stays readable: its file is open
        remove_oldest(&mut audio, max.saturating_sub(covers), |path| {
            path != keep && Some(path) != newest.as_deref()
        });
    }
}

/// What covers may take of `max`, whatever the audio needs.
fn share(max: u64) -> u64 {
    (max / 8).min(COVERS)
}

/// Returns the size of the files that are left.
fn remove_oldest(
    files: &mut [(PathBuf, SystemTime, u64)],
    max: u64,
    may: impl Fn(&Path) -> bool,
) -> u64 {
    files.sort_by_key(|(_, modified, _)| *modified);
    let mut total = files.iter().map(|(_, _, size)| size).sum();
    for (path, _, size) in files {
        if total > max && may(path) && fs::remove_file(path).is_ok() {
            total -= *size;
        }
    }
    total
}

/// A download, removed unless it is kept.
pub(crate) struct Part(PathBuf);

impl Part {
    /// Its length in ms, from the last page: an Ogg stream that was cut off
    /// has no end mark, and the decoder then gives none.
    pub fn length_ms(&self) -> Option<u64> {
        // a page has at most 65 307 bytes
        const TAIL: u64 = 2 * 65_307;
        let mut file = self.open().ok()?;
        let len = file.metadata().ok()?.len();
        file.seek(SeekFrom::Start(len.saturating_sub(TAIL))).ok()?;
        let mut tail = Vec::new();
        file.read_to_end(&mut tail).ok()?;
        let pages = tail.windows(14).rev().filter(|w| w.starts_with(b"OggS\0"));
        let ends = pages.filter_map(|page| <[u8; 8]>::try_from(&page[6..]).ok());
        // -1: no packet ends on that page
        let end = ends.map(i64::from_le_bytes).find(|end| *end >= 0)?;
        // always at 48 kHz; the pre-skip is a few ms
        Some(end as u64 / 48)
    }

    pub fn open(&self) -> Result<File, ApiError> {
        open(&self.0).map_err(disk)
    }
}

impl Drop for Part {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// The server's origin, hashed: the same server gives the same name.
fn origin(client: &Client) -> u64 {
    let mut hash = DefaultHasher::new();
    client.origin().as_str().hash(&mut hash);
    hash.finish()
}

fn quiet() -> ApiError {
    ApiError::Net("the audio stopped coming".into())
}

/// Returns how many bytes came, whatever happened then.
async fn fetch(
    client: &Client,
    track_id: &str,
    part: &Path,
    tuning: Tuning,
) -> (u64, Result<(), ApiError>) {
    let mut size = 0;
    let result = async {
        let mut file = create(part).map_err(disk)?;
        let format = StreamFormat::Opus { max_kbps: KBPS };
        // a transcode may need a while to start
        let request = client.stream(track_id, format, None);
        let response = timeout(tuning.give_up, request).await;
        let mut response = response.map_err(|_| quiet())??;
        loop {
            let chunk = match timeout(tuning.stall, response.chunk()).await {
                Ok(Ok(Some(chunk))) => chunk,
                Ok(Ok(None)) if size > 0 => return Ok(()),
                _ => return Err(quiet()),
            };
            size += chunk.len() as u64;
            if size > MAX_FILE {
                return Err(ApiError::Http(416, "the track is too long".into()));
            }
            file.write_all(&chunk).map_err(disk)?;
        }
    };
    let result = result.await;
    (size, result)
}

/// A full disk and the like: no track will play until it is fixed.
fn disk(err: io::Error) -> ApiError {
    ApiError::Http(0, format!("The cache folder failed: {err}"))
}

fn create(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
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

    /// Machines that share a home folder share the cache: a daemon that
    /// starts removes what its own machine left half downloaded, not what
    /// another one is downloading now.
    #[test]
    fn only_this_machine_s_partial_downloads_are_removed() {
        let dir = tempfile::tempdir().unwrap();
        let here = format!("{}-0001.part", crate::paths::host());
        let there = "ffffffff-0002.part";
        assert!(!here.starts_with("ffffffff-"));
        for name in [here.as_str(), there] {
            fs::write(dir.path().join(name), b"x").unwrap();
        }
        let cache = Cache::new(dir.path());
        assert!(!dir.path().join(&here).exists());
        assert!(dir.path().join(there).exists());
        let part = cache.part().unwrap();
        let name = part.0.file_name().unwrap().to_str().unwrap().to_owned();
        assert!(
            name.starts_with(&format!("{}-", crate::paths::host())),
            "{name}"
        );
    }
}
