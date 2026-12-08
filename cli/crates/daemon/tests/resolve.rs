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
    // nine titles with the letters somewhere do not push the artist's off
    let mut rows: Vec<_> = (1..10)
        .map(|n| album(&format!("Hair {n}"), 2 + n % 4, 2 + n % 4))
        .collect();
    rows.push(album("Moon Safari", 1, 6));
    rows.push(album("Talkie Walkie", 1, 6));
    let wanted = "ask Moon Safari, Talkie Walkie, Hair 4, Hair 8, Hair 1";
    assert!(decided(&rows).starts_with(wanted), "{}", decided(&rows));
    // a title that starts with the name still comes first
    rows.push(album("Air Conditioning", 1, 1));
    assert_eq!(decided(&rows), "play Air Conditioning");
}

/// Without a kind, a name that is also in an artist's is asked about.
#[test]
fn an_album_does_not_beat_the_artist_who_was_named() {
    let artist = |name, rank| row(Kind::Artist, name, rank);
    let sale = album("Beatles for Sale", 1, 1);
    let rows = [sale.clone(), artist("The Beatles", 2)];
    assert_eq!(decided(&rows), "ask The Beatles, Beatles for Sale");
    let playlist = row(Kind::Playlist, "Beatles mix", 1);
    let rows = [playlist, artist("The Beatles", 2)];
    assert_eq!(decided(&rows), "ask The Beatles, Beatles mix");
    // an exact name stays first
    let rows = [album("Dylan", 0, 0), artist("Bob Dylan", 1)];
    assert_eq!(decided(&rows), "ask Dylan, Bob Dylan");
    // the artist is on the list however many albums there are
    let mut rows: Vec<_> = (10..30)
        .map(|n| album(&format!("Beatles {n}"), 1, 1))
        .collect();
    rows.push(artist("The Beatles", 2));
    assert!(decided(&rows).starts_with("ask The Beatles, Beatles 10, Beatles 11"));
    // letters only
    assert_eq!(
        decided(&[sale, artist("Beatlesque", 3)]),
        "play Beatles for Sale"
    );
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
    assert_eq!(decided(&rows), "ask Blue Man, Blue");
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
