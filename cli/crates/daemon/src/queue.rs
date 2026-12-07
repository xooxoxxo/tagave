//! The queue: the entries, their order and a revision. No playback here.

use tagave_api::{QUEUE_MAX_ITEMS, QueueTrack};
use tagave_proto::TrackView;

#[derive(Clone, Debug)]
pub(crate) struct Entry {
    /// Names this entry while it is queued: a track can be queued twice.
    pub uid: u64,
    pub track: QueueTrack,
    /// It failed to play; skipped until someone asks for it.
    pub broken: bool,
}

impl Entry {
    fn playable(&self) -> bool {
        self.track.track.available && !self.broken
    }
}

#[derive(Default)]
pub(crate) struct Queue {
    entries: Vec<Entry>,
    /// Counts changes to the entries or their order; only ever goes up.
    changes: u64,
    last_uid: u64,
}

impl Queue {
    pub fn entries(&self) -> &[Entry] {
        &self.entries
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// 0 when there is no queue. A number is never used for two states.
    pub fn revision(&self) -> u64 {
        if self.is_empty() { 0 } else { self.changes }
    }

    pub fn position(&self, uid: u64) -> Option<usize> {
        self.entries.iter().position(|entry| entry.uid == uid)
    }

    pub fn get(&self, uid: u64) -> Option<&Entry> {
        self.entries.iter().find(|entry| entry.uid == uid)
    }

    pub fn set_broken(&mut self, uid: u64, broken: bool) {
        if let Some(entry) = self.entries.iter_mut().find(|entry| entry.uid == uid) {
            entry.broken = broken;
        }
    }

    /// How many more entries fit.
    pub fn room(&self) -> usize {
        QUEUE_MAX_ITEMS - self.entries.len()
    }

    /// A new play: earlier failures are forgotten with the old entries.
    pub fn replace(&mut self, tracks: Vec<QueueTrack>) {
        self.entries.clear();
        self.insert(0, tracks);
    }

    /// What does not fit is left out. Returns the first new entry.
    pub fn insert(&mut self, at: usize, mut tracks: Vec<QueueTrack>) -> Option<u64> {
        tracks.truncate(self.room());
        self.changes += 1;
        let first = self.last_uid + 1;
        let any = !tracks.is_empty();
        let new: Vec<Entry> = tracks
            .into_iter()
            .map(|track| {
                self.last_uid += 1;
                Entry {
                    uid: self.last_uid,
                    track,
                    broken: false,
                }
            })
            .collect();
        self.entries.splice(at..at, new);
        any.then_some(first)
    }

    /// Takes out the entries at these indexes, all in range.
    pub fn remove(&mut self, indexes: &[u32]) {
        self.changes += 1;
        let mut at = 0;
        self.entries.retain(|_| {
            at += 1;
            !indexes.contains(&(at - 1))
        });
    }

    /// Both indexes are in range.
    pub fn move_entry(&mut self, from: usize, to: usize) {
        if from != to {
            self.changes += 1;
            let entry = self.entries.remove(from);
            self.entries.insert(to, entry);
        }
    }

    pub fn clear(&mut self) {
        self.changes += 1;
        self.entries.clear();
    }

    /// The first entry from index `from` on that can play.
    pub fn playable_from(&self, from: usize) -> Option<u64> {
        let mut rest = self.entries.iter().skip(from);
        rest.find(|entry| entry.playable()).map(|entry| entry.uid)
    }

    pub fn next(&self, uid: u64) -> Option<u64> {
        self.playable_from(self.position(uid)? + 1)
    }

    pub fn previous(&self, uid: u64) -> Option<u64> {
        let mut before = self.entries[..self.position(uid)?].iter().rev();
        before.find(|entry| entry.playable()).map(|entry| entry.uid)
    }

    /// `b` follows `a` on their album, so nothing may come between them.
    pub fn continues(&self, a: u64, b: u64) -> bool {
        let (Some(a), Some(b)) = (self.get(a), self.get(b)) else {
            return false;
        };
        let (x, y) = (&a.track.track, &b.track.track);
        let (Some(from), Some(to)) = (x.track_no, y.track_no) else {
            return false;
        };
        a.track.album_id == b.track.album_id
            && ((x.disc_no == y.disc_no && to == from.saturating_add(1))
                || (y.disc_no == x.disc_no.saturating_add(1) && to == 1))
    }
}

pub(crate) fn view(track: &QueueTrack) -> TrackView {
    let t = &track.track;
    TrackView {
        id: t.local_track_id.clone(),
        title: t.title.clone(),
        artist: t.artist.clone(),
        album: t.album.clone(),
        year: track.year,
        track_no: t.track_no,
        duration_ms: t.duration_ms,
        cover_url: track.cover_url.clone(),
    }
}
