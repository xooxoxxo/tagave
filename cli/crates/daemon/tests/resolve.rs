//! Loose names: folding, the order, and when to play without asking.

use tagave_daemon::{Candidate, Decision, decide, fold};
use tagave_proto::Kind;

fn row(kind: Kind, title: &str, rank: u8) -> Candidate {
    Candidate {
        kind,
        id: Some(title.to_lowercase()),
        title: title.into(),
        sub: String::new(),
        year: None,
        rank,
        title_rank: None,
        likeness: 0,
    }
}

fn album(title: &str, rank: u8, title_rank: u8) -> Candidate {
    Candidate {
        title_rank: Some(title_rank),
        ..row(Kind::Album, title, rank)
    }
}

/// `play <title>`, or `ask <title>, <title>`.
fn decided(rows: &[Candidate]) -> String {
    let decision = decide(rows);
    // the server's order does not matter
    let turned: Vec<_> = rows.iter().rev().cloned().collect();
    assert_eq!(decide(&turned), decision);
    match decision {
        Decision::Play(row) => format!("play {}", row.title),
        Decision::Ask(choices) => {
            let numbers: Vec<_> = choices.iter().map(|choice| choice.n).collect();
            assert_eq!(numbers, (1..=choices.len() as u32).collect::<Vec<_>>());
            let titles: Vec<_> = choices.iter().map(|c| c.title.as_str()).collect();
            format!("ask {}", titles.join(", "))
        }
    }
}

/// Strings from textMatch.test.ts and search.test.ts on the server, too.
#[test]
fn names_fold_as_on_the_server() {
    for (name, folded) in [
        ("Sigur Rós", "sigur ros"),
        ("AC/DC", "ac dc"),
        ("坂本龍一", "坂本龍一"),
        ("  Road-Salt  (One) ", "road salt one"),
        ("Björk", "bjork"),
        ("Bjo\u{308}rk", "bjork"),
        ("Ágætis byrjun", "agaetis byrjun"),
        ("100% pure_sound\\mix", "100 pure sound mix"),
        ("Møme ŁØDŹ Straße", "mome lodz strasse"),
        ("Işık IŞIK İstanbul", "isik isik istanbul"),
        ("ΜΊΚΗΣ", "μικησ"),
        // marks that make another letter
        ("ガラス", "ガラス"),
        ("カ\u{3099}ラス", "ガラス"),
        ("Чайковский Ёлка", "чайковский елка"),
        ("한국", "한국"),
        ("!!!", ""),
    ] {
        assert_eq!(fold(name), folded, "{name}");
    }
}

#[test]
fn one_exact_or_whole_word_match_plays() {
    let blue = album("Kind of Blue", 0, 0);
    assert_eq!(decided(std::slice::from_ref(&blue)), "play Kind of Blue");
    let more = album("Kind of Blue Live", 1, 1);
    assert_eq!(decided(&[more.clone(), blue]), "play Kind of Blue");
    assert_eq!(decided(&[more]), "play Kind of Blue Live");
    // the server's tier 3: it starts with the letters
    assert_eq!(decided(&[album("Kind of Blue", 3, 3)]), "ask Kind of Blue");
    assert_eq!(decided(&[]), "ask ");
}

#[test]
fn other_names_ask_best_first_then_by_title() {
    let rows = [
        album("Kind of Blue", 2, 2),
        album("Bluets", 3, 3),
        album("Into the Blue", 2, 2),
        album("Almost Blue", 2, 2),
    ];
    let wanted = "ask Almost Blue, Into the Blue, Kind of Blue, Bluets";
    assert_eq!(decided(&rows), wanted);
    // two with the same name
    let other = Candidate {
        id: Some("b2".into()),
        ..album("Blue", 0, 0)
    };
    assert_eq!(decided(&[album("Blue", 0, 0), other]), "ask Blue, Blue");
    let many: Vec<_> = (10..30).map(|n| album(&format!("{n}"), 2, 2)).collect();
    assert_eq!(decided(&many), "ask 10, 11, 12, 13, 14, 15, 16, 17, 18");
}

/// An exact artist gives each of their albums the rank 1.
#[test]
fn an_artist_s_name_plays_no_album() {
    assert_eq!(decided(&[album("Teardrop", 1, 6)]), "ask Teardrop");
    let rows = [album("Mezzanine", 1, 6), album("Massive", 2, 2)];
    assert_eq!(decided(&rows), "ask Massive, Mezzanine");
}

#[test]
fn an_exact_artist_wins_outright() {
    let artist = row(Kind::Artist, "Weezer", 0);
    let rows = [
        album("Weezer", 0, 0),
        artist.clone(),
        row(Kind::Playlist, "Weezer", 0),
    ];
    let Decision::Play(found) = decide(&rows) else {
        panic!("it asks");
    };
    assert_eq!(found, artist);
    let namesake = Candidate {
        id: None,
        ..artist.clone()
    };
    assert!(matches!(
        decide(&[artist, namesake]),
        Decision::Ask(choices) if choices.len() == 2
    ));
    let rows = [album("Blue", 1, 1), row(Kind::Artist, "Blue Man", 1)];
    assert_eq!(decided(&rows), "ask Blue, Blue Man");
}

/// The closest of many loose matches must not fall off the list.
#[test]
fn typos_go_by_likeness() {
    let mut rows: Vec<_> = (10..30).map(|n| album(&format!("{n}"), 6, 6)).collect();
    rows.push(Candidate {
        likeness: 700,
        ..album("Kind of Blue", 6, 6)
    });
    assert!(decided(&rows).starts_with("ask Kind of Blue, 10, 11"));
}
