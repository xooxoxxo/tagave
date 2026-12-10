//! The queue: the entries, their order and a revision. No playback here.

use std::collections::{HashMap, VecDeque};

use tagave_api::{Origin, QUEUE_MAX_ITEMS, QueueContext, QueueEntry, QueueItem, QueueTrack};
use tagave_proto::TrackView;

#[derive(Clone, Debug)]
pub(crate) struct Entry {
    /// Names this entry while it is queued: a track can be queued twice.
    pub uid: u64,
    pub track: QueueTrack,
    pub origin: Origin,
    /// It failed to play; skipped until someone asks for it.
    pub broken: bool,
}

impl Entry {
    pub fn playable(&self) -> bool {
        self.track.track.available && !self.broken
    }
}

#[derive(Clone, Default)]
pub(crate) struct Queue {
    entries: Vec<Entry>,
    /// The album, artist or playlist that was started.
    pub context: Option<QueueContext>,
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

    /// Unlike the revision, this also tells one empty queue from another.
    pub fn changes(&self) -> u64 {
        self.changes
    }

    pub fn ids(&self) -> Vec<String> {
        let tracks = self.entries.iter().map(|entry| &entry.track.track);
        tracks.map(|track| track.local_track_id.clone()).collect()
    }

    /// The entries as the server keeps them.
    pub fn items(&self) -> Vec<QueueItem> {
        let items = self.entries.iter().map(|entry| QueueItem {
            id: entry.track.track.local_track_id.clone(),
            origin: entry.origin.clone(),
        });
        items.collect()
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

    /// Becomes `planned`, a changed copy of this queue. Failures since the copy
    /// was made are kept.
    pub fn become_planned(&mut self, mut planned: Queue) {
        for entry in &mut planned.entries {
            if let Some(now) = self.get(entry.uid) {
                entry.broken = now.broken;
            }
        }
        *self = planned;
    }

    /// How many more entries fit.
    pub fn room(&self) -> usize {
        QUEUE_MAX_ITEMS.saturating_sub(self.entries.len())
    }

    /// A new play: earlier failures are forgotten with the old entries.
    pub fn replace(
        &mut self,
        tracks: Vec<QueueTrack>,
        origin: &Origin,
        context: Option<QueueContext>,
    ) {
        self.entries.clear();
        self.context = context;
        self.insert(0, tracks, origin);
    }

    /// Takes the server's entries. One that was here before keeps its uid, so
    /// what plays is still found; `keep` names the new index of one of them.
    /// The same tracks in the same order are no change.
    pub fn sync(
        &mut self,
        entries: Vec<QueueEntry>,
        context: Option<QueueContext>,
        keep: Option<(usize, u64)>,
    ) {
        let id = |track: &QueueTrack| track.track.local_track_id.clone();
        let same = entries.len() == self.entries.len()
            && entries
                .iter()
                .zip(&self.entries)
                .all(|(new, old)| id(&new.track) == id(&old.track));
        self.context = context;
        if same {
            for (old, new) in self.entries.iter_mut().zip(entries) {
                old.track = new.track;
                old.origin = new.origin;
            }
            return;
        }
        self.changes += 1;
        let mut known: HashMap<String, VecDeque<(u64, bool)>> = HashMap::new();
        for old in &self.entries {
            if keep.is_none_or(|(_, uid)| uid != old.uid) {
                let known = known.entry(id(&old.track)).or_default();
                known.push_back((old.uid, old.broken));
            }
        }
        let mut new = Vec::with_capacity(entries.len());
        for (at, entry) in entries.into_iter().enumerate() {
            let kept = keep.filter(|(index, _)| *index == at);
            let kept = kept.map(|(_, uid)| (uid, false));
            let again = || known.get_mut(&id(&entry.track))?.pop_front();
            let (uid, broken) = kept.or_else(again).unwrap_or_else(|| {
                self.last_uid += 1;
                (self.last_uid, false)
            });
            new.push(Entry {
                uid,
                track: entry.track,
                origin: entry.origin,
                broken,
            });
        }
        self.entries = new;
    }

    /// The entry nearest to `index` that holds this track.
    pub fn nearest(&self, index: usize, track_id: &str) -> Option<u64> {
        let entries = self.entries.iter().enumerate();
        entries
            .filter(|(_, entry)| entry.track.track.local_track_id == track_id)
            .min_by_key(|(at, _)| at.abs_diff(index))
            .map(|(_, entry)| entry.uid)
    }

    /// What does not fit is left out. Returns the first new entry.
    pub fn insert(
        &mut self,
        at: usize,
        mut tracks: Vec<QueueTrack>,
        origin: &Origin,
    ) -> Option<u64> {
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
                    origin: origin.clone(),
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
        self.context = None;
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

#[cfg(test)]
mod tests {
    use super::*;

    fn tracks(ids: &str) -> Vec<QueueEntry> {
        let track = |id: char| {
            let json = format!(
                r#"{{"localTrackId":"{id}","discNo":1,"title":"","artist":"","album":"",
                "albumArtist":"","available":true,"albumId":"a","origin":"context"}}"#
            );
            serde_json::from_str(&json).unwrap()
        };
        ids.chars().map(track).collect()
    }

    fn uids(queue: &Queue) -> Vec<u64> {
        queue.entries().iter().map(|entry| entry.uid).collect()
    }

    #[test]
    fn the_server_s_entries_keep_their_uids_and_count_only_changes() {
        let mut queue = Queue::default();
        queue.sync(tracks("abca"), None, None);
        assert_eq!((uids(&queue), queue.revision()), (vec![1, 2, 3, 4], 1));
        queue.sync(tracks("abca"), None, None);
        assert_eq!((uids(&queue), queue.revision()), (vec![1, 2, 3, 4], 1));
        // the second `a` plays, and is the one left
        assert_eq!(queue.nearest(3, "a"), Some(4));
        queue.sync(tracks("xac"), None, Some((1, 4)));
        assert_eq!((uids(&queue), queue.revision()), (vec![5, 4, 3], 2));
        queue.clear();
        assert_eq!(queue.revision(), 0);
        queue.sync(tracks("a"), None, None);
        assert_eq!((uids(&queue), queue.revision()), (vec![6], 4));
    }

    /// A newer server may allow more.
    #[test]
    fn a_queue_longer_than_the_limit_has_no_room() {
        let mut queue = Queue::default();
        queue.sync(tracks(&"a".repeat(QUEUE_MAX_ITEMS + 1)), None, None);
        assert_eq!(queue.room(), 0);
    }
}
