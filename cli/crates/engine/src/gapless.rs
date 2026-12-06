//! Gapless trim data from the `iTunSMPB` tag.
//!
//! Apple's AAC encoder (and iTunes, qaac, afconvert) writes the encoder
//! delay, the end padding and the real length into a freeform MP4 tag,
//! `----:com.apple.iTunes:iTunSMPB`, as hex words:
//!
//! ```text
//!  00000000 00000840 0000037C 000000000000AC44 00000000 …
//!  (zero)   delay    padding  frames (64 bit)  (unused)
//! ```
//!
//! Symphonia's MP4 reader passes the tag through as metadata but does not
//! apply it (it ignores edit lists too), so the decoder trims these frames
//! itself. MP3 (LAME/Xing) and Opus (pre-skip, end granule) trim inside
//! Symphonia and the libopus adapter.

use symphonia::core::meta::{MetadataRevision, RawValue};

/// Frames to drop at the start and the end of a decoded stream.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub(crate) struct Trim {
    pub delay: u32,
    pub padding: u32,
    /// The playable length, when the tag gives it.
    pub frames: Option<u64>,
}

/// Parses an `iTunSMPB` value. `None` when it is malformed.
pub(crate) fn parse_itunsmpb(value: &str) -> Option<Trim> {
    let mut words = value.split_whitespace();
    let _zero = words.next()?;
    let delay = u32::from_str_radix(words.next()?, 16).ok()?;
    let padding = u32::from_str_radix(words.next()?, 16).ok()?;
    let frames = words
        .next()
        .and_then(|w| u64::from_str_radix(w, 16).ok())
        .filter(|&f| f > 0);
    Some(Trim {
        delay,
        padding,
        frames,
    })
}

/// Finds an `iTunSMPB` tag in a metadata revision.
pub(crate) fn find_itunsmpb(rev: &MetadataRevision) -> Option<Trim> {
    let tags = rev
        .media
        .tags
        .iter()
        .chain(rev.per_track.iter().flat_map(|t| t.metadata.tags.iter()));
    for tag in tags {
        if !tag.raw.key.to_ascii_lowercase().ends_with("itunsmpb") {
            continue;
        }
        let text = match &tag.raw.value {
            RawValue::String(s) => s.as_str().to_owned(),
            RawValue::Binary(b) => String::from_utf8_lossy(b).into_owned(),
            _ => continue,
        };
        if let Some(t) = parse_itunsmpb(&text) {
            return Some(t);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_apple_aac() {
        let t = parse_itunsmpb(
            " 00000000 00000840 0000037C 000000000000AC44 00000000 00000000 00000000",
        );
        assert_eq!(
            t,
            Some(Trim {
                delay: 2112,
                padding: 892,
                frames: Some(44_100)
            })
        );
    }

    #[test]
    fn length_is_optional() {
        let t = parse_itunsmpb("00000000 00000840 00000000").unwrap();
        assert_eq!((t.delay, t.padding, t.frames), (2112, 0, None));
        let t = parse_itunsmpb("00000000 00000840 00000000 0000000000000000").unwrap();
        assert_eq!(t.frames, None, "a zero length means unknown");
    }

    #[test]
    fn rejects_junk() {
        assert_eq!(parse_itunsmpb(""), None);
        assert_eq!(parse_itunsmpb("00000000 zz 00000000"), None);
        assert_eq!(parse_itunsmpb("00000000 00000840"), None);
    }
}
