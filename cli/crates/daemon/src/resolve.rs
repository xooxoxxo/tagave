//! What a loose name means: the order of its matches, and whether the first
//! one plays without asking.

use std::cmp::Reverse;

use tagave_proto::{Choice, Kind, MAX_CHOICES};

use crate::fold::fold;

/// Something that a name could mean.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Candidate {
    pub kind: Kind,
    /// `None` for an artist known only from tags.
    pub id: Option<String>,
    pub title: String,
    pub sub: String,
    pub year: Option<i32>,
    /// The server's tier: 0 is exact, 1 starts with the name as whole words,
    /// 6 is a typo away.
    pub rank: u8,
    /// An album's own: `rank` also counts its artist.
    pub title_rank: Option<u8>,
    /// How alike it and the name are, 0 to 1000.
    pub likeness: u16,
}

impl Candidate {
    /// The tier of its own name.
    pub(crate) fn tier(&self) -> u8 {
        self.title_rank.unwrap_or(self.rank)
    }

    fn is_exact_artist(&self) -> bool {
        self.kind == Kind::Artist && self.tier() == 0
    }

    pub(crate) fn choice(self, n: u32) -> Choice {
        Choice {
            n,
            kind: self.kind,
            id: self.id,
            title: self.title,
            sub: self.sub,
            year: self.year,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Decision {
    Play(Candidate),
    /// At most [`MAX_CHOICES`]; none when nothing matches.
    Ask(Vec<Choice>),
}

/// Plays the only one in the best tier, if its name is the one asked for or
/// starts with it as whole words. An artist of exactly that name wins from
/// everything else.
pub fn decide(results: &[Candidate]) -> Decision {
    let rows = ordered(results.to_vec());
    let alone = match &rows[..] {
        [] => false,
        [_] => true,
        [first, second, ..] if first.is_exact_artist() => !second.is_exact_artist(),
        [first, second, ..] => first.tier() < second.tier(),
    };
    match rows.first() {
        Some(first) if alone && first.tier() <= 1 => Decision::Play(first.clone()),
        _ => Decision::Ask(choices(rows, MAX_CHOICES as usize)),
    }
}

/// Best first, then by title. The same matches always come in the same order,
/// whatever order the server has them in: `pick` counts on it.
pub(crate) fn ordered(mut rows: Vec<Candidate>) -> Vec<Candidate> {
    rows.sort_by_cached_key(|row| {
        // among typos the closest, not the first of the alphabet
        let typo = if row.rank == 6 { row.likeness } else { 0 };
        (
            (row.tier(), !row.is_exact_artist(), row.rank, Reverse(typo)),
            (fold(&row.title), row.title.clone(), row.sub.clone()),
            (row.year, row.kind as u8, row.id.clone()),
        )
    });
    rows
}

/// The first `most`, numbered.
pub(crate) fn choices(rows: Vec<Candidate>, most: usize) -> Vec<Choice> {
    let rows = (1..).zip(rows.into_iter().take(most));
    rows.map(|(n, row)| row.choice(n)).collect()
}
