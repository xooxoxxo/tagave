//! The player's volume, kept in a small file across restarts.

use std::convert::Infallible;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use tokio::sync::watch;
use tokio::time::sleep;

use crate::config::replace;

/// A held key changes the volume many times a second.
const PAUSE: Duration = Duration::from_secs(1);

pub(crate) struct Keeper {
    path: PathBuf,
    volume: watch::Receiver<u8>,
    /// What the file says.
    kept: u8,
}

impl Keeper {
    /// The sender has the volume kept last: 100 when the file is missing or
    /// damaged.
    pub fn new(path: PathBuf) -> (watch::Sender<u8>, Self) {
        let text = fs::read_to_string(&path).unwrap_or_default();
        let kept = text.trim().parse().ok().filter(|volume| *volume <= 100);
        let kept = kept.unwrap_or(100);
        let (tx, volume) = watch::channel(kept);
        (tx, Self { path, volume, kept })
    }

    /// Writes a change at once, and the next ones together.
    pub async fn run(&mut self) -> Infallible {
        while self.volume.changed().await.is_ok() {
            self.save();
            sleep(PAUSE).await;
        }
        std::future::pending().await
    }

    /// A volume that cannot be written is tried again with the next one.
    pub fn save(&mut self) {
        let volume = *self.volume.borrow_and_update();
        if volume != self.kept && replace(&self.path, &format!("{volume}\n")).is_ok() {
            self.kept = volume;
        }
    }
}
