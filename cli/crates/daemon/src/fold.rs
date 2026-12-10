//! Names as they are compared: the server's `foldedColumn` (Postgres' `lower`
//! and `unaccent`) and its ranking (`rankSql`), for what the server does not
//! search.

use std::collections::BTreeSet;

use icu_normalizer::{ComposingNormalizerBorrowed, DecomposingNormalizerBorrowed};

/// Lowercase words without accents, one blank between them.
pub fn fold(name: &str) -> String {
    let plain = plain(name);
    let words = plain.split(|c: char| !c.is_alphanumeric());
    let words: Vec<_> = words.filter(|word| !word.is_empty()).collect();
    words.join(" ")
}

/// Accents as one letter with theirs, which is how tags are written. A name
/// copied from a Mac's file names has them apart.
pub(crate) fn composed(name: &str) -> String {
    ComposingNormalizerBorrowed::new_nfc()
        .normalize(name)
        .into_owned()
}

/// Lowercase and without accents; punctuation stays.
fn plain(name: &str) -> String {
    let lower: String = name.chars().flat_map(char::to_lowercase).collect();
    let apart = DecomposingNormalizerBorrowed::new_nfkd().normalize(&lower);
    let mut plain = String::with_capacity(apart.len());
    // й is a letter of its own, ё is not
    let mut keeps_marks = false;
    for c in apart.chars() {
        if ('\u{300}'..='\u{36f}').contains(&c) {
            if keeps_marks {
                plain.push(c);
            }
            continue;
        }
        keeps_marks = ('\u{400}'..='\u{52f}').contains(&c) && c != 'е';
        match letters(c) {
            Some(letters) => plain.push_str(letters),
            None => plain.push(c),
        }
    }
    composed(&plain)
}

/// From `unaccent.rules`: letters of living languages that do not come apart.
fn letters(c: char) -> Option<&'static str> {
    Some(match c {
        'æ' => "ae",
        'œ' => "oe",
        'ß' => "ss",
        'þ' => "th",
        'ø' => "o",
        'ı' | 'ɨ' => "i",
        'ł' => "l",
        'đ' | 'ð' | 'ɖ' | 'ɗ' => "d",
        'ħ' => "h",
        'ŋ' | 'ɲ' => "n",
        'ŧ' => "t",
        'ĸ' => "q",
        'ɓ' => "b",
        'ɛ' => "e",
        'ƒ' => "f",
        'ƙ' => "k",
        'ʉ' => "u",
        'ʋ' => "v",
        'ƴ' => "y",
        'ʹ' | 'ʻ' | 'ʼ' | 'ʽ' => "'",
        _ => return None,
    })
}

/// How well `name` fits `query`, as the server ranks it: 0 is exact, 6 a typo
/// away. `None`: not at all.
pub(crate) fn rank(name: &str, query: &str) -> Option<u8> {
    let (plain_name, plain_query) = (plain(name), plain(query));
    let words = fold(query);
    let has = |text: String| !words.is_empty() && format!(" {} ", fold(name)).contains(&text);
    let starts = format!(" {} ", fold(name)).starts_with(&format!(" {words} "));
    let tiers = [
        plain_name == plain_query,
        !words.is_empty() && starts,
        has(format!(" {words} ")),
        plain_name.starts_with(&plain_query),
        has(format!(" {words}")),
        plain_name.contains(&plain_query),
        query.chars().count() >= 4 && likeness(name, query) >= 300,
    ];
    tiers.iter().position(|fits| *fits).map(|tier| tier as u8)
}

/// `similarity` of Postgres' pg_trgm, 0 to 1000.
pub(crate) fn likeness(a: &str, b: &str) -> u16 {
    let parts = |text: &str| {
        let mut parts = BTreeSet::new();
        for word in fold(text).split_whitespace() {
            let word: Vec<_> = format!("  {word} ").chars().collect();
            parts.extend(word.windows(3).map(<[char]>::to_vec));
        }
        parts
    };
    let (a, b) = (parts(a), parts(b));
    let all = a.union(&b).count();
    (a.intersection(&b).count() * 1000)
        .checked_div(all)
        .unwrap_or(0) as u16
}

#[cfg(test)]
mod tests {
    use super::{likeness, rank};

    /// The examples at `rankSql`, and search.test.ts.
    #[test]
    fn the_server_s_tiers() {
        for (query, name, tier) in [
            ("road salt one", "Road Salt One", Some(0)),
            ("bjork", "Björk", Some(0)),
            ("Björk", "bjork", Some(0)),
            ("road salt", "Road Salt One", Some(1)),
            ("ac dc", "AC/DC", Some(1)),
            ("salt", "Road Salt One", Some(2)),
            ("salt", "Salty Dog", Some(3)),
            ("salt", "Sea Saltwater", Some(4)),
            ("salt", "Basalt", Some(5)),
            ("nightmares on wx", "Nightmares on Wax", Some(6)),
            ("salt", "Blue", None),
            ("!!!", "!!!", Some(0)),
            ("!!!", "Blue", None),
        ] {
            assert_eq!(rank(name, query), tier, "{query}: {name}");
        }
        // select similarity('word', 'two words') is 0.36363637
        assert_eq!(likeness("word", "two words"), 363);
        assert_eq!(likeness("!", "?"), 0);
    }
}
