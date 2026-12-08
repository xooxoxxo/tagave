use std::os::unix::fs::symlink;

use super::*;

#[test]
fn keys_read_as_they_are_set() {
    let mut config = Config::default();
    for (key, value) in [
        ("name", "Desk"),
        ("output", "USB DAC"),
        ("crossfade", "4"),
        ("normalize", "album"),
        ("library", "l1"),
        ("layout", "panes"),
        ("theme.accent", "#ff0000"),
        ("cache_max", "500MB"),
        ("idle_release", "5"),
        ("server", "https://music.example/"),
        ("keys.next", "x"),
    ] {
        config.set(key, value).unwrap();
        assert_eq!(config.get(key).unwrap().as_deref(), Some(value), "{key}");
    }
    assert_eq!((config.crossfade_s, config.idle_release_s), (4, 5));
    assert_eq!(config.cache_max, ByteSize(500_000_000));
    config.set("output", "").unwrap();
    config.set("crossfade", "").unwrap();
    assert_eq!((config.output, config.crossfade_s), (None, 0));
}

/// The server refuses a blank name. It also trims U+FEFF, which is not white
/// space to Rust.
#[test]
fn a_blank_name_is_the_default_one() {
    for blank in ["", "  \t", "\u{a0}\u{3000}", "\u{feff}", " \u{feff} "] {
        let mut config = Config::default();
        config.set("name", "Desk").unwrap();
        config.set("name", blank).unwrap();
        assert_eq!(config, Config::default(), "{blank:?}");
        // the same in the file
        let doc = format!("name = \"{blank}\"").parse().unwrap();
        assert_eq!(Config::parse(&doc).unwrap(), config, "{blank:?}");
    }
}

#[test]
fn wrong_keys_and_values_are_refused() {
    let mut config = Config::default();
    for (key, value) in [
        ("crossfade", "13"),
        ("crossfade", "x"),
        ("normalize", "loud"),
        ("cache_max", "-1GB"),
        ("cache_max", "lots"),
        ("idle_release", "-1"),
        ("server", "ftp://music.example"),
        ("server", "https://ada:secret@music.example"),
        ("device_id", "another-device"),
        ("volume", "1"),
        ("keys.", "x"),
    ] {
        assert!(config.set(key, value).is_err(), "{key} = {value}");
    }
    assert_eq!(config, Config::default());
    assert!(config.get("volume").is_err());
}

#[test]
fn a_change_keeps_the_rest_of_the_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config.toml");
    let text = "# mine\ncrossfade = 2 # seconds\nlater = [1, 2]\n\n[theme]\naccent = \"red\"\n";
    fs::write(&path, text).unwrap();
    let mut config = Config::load(&path).unwrap();
    assert_eq!(config.crossfade_s, 2);
    config.set("crossfade", "5").unwrap();
    config.set("theme.dim", "grey").unwrap();
    config.save(&path).unwrap();
    let saved = fs::read_to_string(&path).unwrap();
    for part in [
        "# mine\n",
        "crossfade = 5 # seconds",
        "later = [1, 2]",
        "accent = \"red\"",
    ] {
        assert!(saved.contains(part), "{part} in {saved}");
    }
    assert_eq!(Config::load(&path).unwrap(), config);
}

#[test]
fn the_device_keeps_its_id() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("new/config.toml");
    let id = Config::load(&path).unwrap().device_id;
    assert_eq!(id.len(), 36);
    assert_eq!(Config::load(&path).unwrap().device_id, id);
}

#[test]
fn a_linked_file_stays_a_link() {
    let dir = tempfile::tempdir().unwrap();
    let (target, path) = (
        dir.path().join("dotfiles.toml"),
        dir.path().join("config.toml"),
    );
    fs::write(&target, "name = \"Desk\"\n").unwrap();
    symlink(&target, &path).unwrap();
    let id = Config::load(&path).unwrap().device_id;
    assert!(fs::symlink_metadata(&path).unwrap().is_symlink());
    assert!(fs::read_to_string(&target).unwrap().contains(&id));
}

#[test]
fn a_damaged_file_is_kept_and_not_quoted() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config.toml");
    fs::write(&path, "name = \"Desk\"\noops = \"hidden-value").unwrap();
    let err = Config::load(&path).unwrap_err().to_string();
    assert!(
        err.contains("line 2") && !err.contains("hidden-value"),
        "{err}"
    );
    assert!(fs::read_to_string(&path).unwrap().contains("hidden-value"));
}

#[test]
fn sizes() {
    let parse = |text: &str| text.parse::<ByteSize>().map(|size| size.0);
    assert_eq!(parse("2GB"), Ok(2_000_000_000));
    assert_eq!(parse("1.5 gib"), Ok(1_610_612_736));
    assert_eq!(parse("1000"), Ok(1000));
    assert_eq!(parse(""), Err(()));
    assert_eq!(ByteSize(2_000_000_000).to_string(), "2GB");
    assert_eq!(ByteSize(1234).to_string(), "1234");
}
