//! Covers, as files in the cache folder for whoever shows them.
//!
//! They stay out of the audio's way: they come over the connection of the
//! short calls, one at a time, and take none of the audio's two streams. They
//! have a share of the cache folder: a new cover pushes out older covers once
//! that is full, and before that the oldest audio.
//!
//! A file's name is a hash of the server and the address. Its time is when it
//! was fetched: after a day it is fetched again, as the server's own cache
//! header says.

use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::time::Duration;

use tagave_api::ApiError;
use tokio::time::timeout;

use crate::cache::Cache;
use crate::session::Session;

/// The server's covers are 300 pixels wide, about 30 KB.
const MAX: usize = 2 << 20;
const FRESH: Duration = Duration::from_secs(24 * 3600);
/// The only format the server sends. While it still makes the cover it sends
/// an SVG, which is no cover.
const JPEG: [u8; 3] = [0xff, 0xd8, 0xff];

pub(crate) struct Covers {
    cache: Cache,
    one: tokio::sync::Mutex<()>,
}

impl Covers {
    pub fn new(folder: &Path) -> Self {
        Self {
            cache: Cache::at(folder),
            one: tokio::sync::Mutex::default(),
        }
    }

    /// The file of the cover at `url`; `None` when there is none. `limit`: how
    /// long the server may take. `max`: the most the folder may hold.
    pub async fn get(
        &self,
        session: &Session,
        url: &str,
        limit: Duration,
        max: u64,
    ) -> Result<Option<PathBuf>, ApiError> {
        let mut hash = DefaultHasher::new();
        (session.server.as_str(), url).hash(&mut hash);
        let path = self.cache.file(&format!("{:016x}.jpg", hash.finish()));
        let _one = self.one.lock().await;
        let age = Cache::age(&path);
        if age.is_some_and(|age| age < FRESH) {
            return Ok(Some(path));
        }
        let fetched = timeout(limit, fetch(session, url)).await;
        let image = match fetched.unwrap_or_else(|_| Err(ApiError::Net("timed out".into()))) {
            Ok(Some(image)) => image,
            Ok(None) | Err(ApiError::Http(404, _)) => return Ok(None),
            // the old one will do
            Err(err) if age.is_some() && err != ApiError::Unauthorized => return Ok(Some(path)),
            Err(err) => return Err(err),
        };
        Ok(self.cache.keep_cover(&image, &path, max)?.then_some(path))
    }
}

/// `None`: not a cover, or too large.
async fn fetch(session: &Session, url: &str) -> Result<Option<Vec<u8>>, ApiError> {
    let mut response = session.api.artwork(url).await?;
    let mut image = Vec::new();
    loop {
        let chunk = response.chunk().await;
        match chunk.map_err(|_| ApiError::Net("the cover broke off".into()))? {
            Some(chunk) if image.len() + chunk.len() > MAX => return Ok(None),
            Some(chunk) => image.extend_from_slice(&chunk),
            None => return Ok(Some(image).filter(|image| image.starts_with(&JPEG))),
        }
    }
}
