//! Gapless trim data from the `iTunSMPB` tag, or else from an MP4 edit list.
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
//! itself. Files without the tag (ffmpeg's AAC, for one) carry the same
//! facts in the audio track's edit list (`moov/trak/edts/elst`):
//! `media_time` is the delay and `segment_duration` the length; the media
//! header (`mdhd`) gives the media timescale and the coded length, and the
//! movie header (`mvhd`) the timescale of `segment_duration`.
//! [`read_edit_list`] reads those boxes itself, before the probe. MP3 (LAME/Xing) and Opus (pre-skip, end granule) trim inside
//! Symphonia and the libopus adapter.

use std::io::{Read, Seek, SeekFrom};

use symphonia::core::meta::{MetadataRevision, RawValue};

/// Frames to drop at the start and the end of a decoded stream.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub(crate) struct Trim {
    pub delay: u32,
    pub padding: u32,
    /// The playable length, when the tag gives it.
    pub frames: Option<u64>,
}

/// The longest delay or padding taken from a tag, 4 s at 48 kHz. Encoders
/// write a few thousand frames, and the padding is held in memory.
const MAX_TRIM: u32 = 192_000;

/// Parses an `iTunSMPB` value. `None` when it is malformed or trims more
/// than [`MAX_TRIM`].
pub(crate) fn parse_itunsmpb(value: &str) -> Option<Trim> {
    let mut words = value.split_whitespace();
    let _zero = words.next()?;
    let delay = u32::from_str_radix(words.next()?, 16).ok()?;
    let padding = u32::from_str_radix(words.next()?, 16).ok()?;
    if delay > MAX_TRIM || padding > MAX_TRIM {
        return None;
    }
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

/// An MP4 audio track's edit, in its media timescale.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct EditList {
    pub timescale: u32,
    /// The first media frame played (`media_time`).
    pub delay: u64,
    /// Frames played (`segment_duration`, converted to the media timescale).
    pub frames: u64,
    /// The coded length (`mdhd` duration).
    pub duration: u64,
}

impl EditList {
    /// The trim at the decoder's sample `rate`.
    pub fn trim(&self, rate: u32) -> Trim {
        let at =
            |v: u64| (u128::from(v) * u128::from(rate) / u128::from(self.timescale.max(1))) as u64;
        let delay = at(self.delay);
        let frames = at(self.frames);
        let padding = at(self.duration).saturating_sub(delay + frames);
        Trim {
            delay: delay.min(u64::from(u32::MAX)) as u32,
            padding: padding.min(u64::from(u32::MAX)) as u32,
            frames: Some(frames),
        }
    }
}

/// The largest `moov` box read into memory.
const MAX_MOOV: u64 = 64 << 20;

/// Reads the first audio track's edit list from an MP4 file. `None` for
/// anything else, for an edit list that is not one plain edit (an optional
/// leading empty edit, then one edit at rate 1), and on any read error.
/// Leaves the reader wherever it stopped: rewind it after.
pub(crate) fn read_edit_list<R: Read + Seek + ?Sized>(r: &mut R) -> Option<EditList> {
    r.seek(SeekFrom::Start(0)).ok()?;
    let mut first = true;
    loop {
        let (kind, body) = box_header(r)?;
        if first && &kind != b"ftyp" {
            return None;
        }
        first = false;
        let body = match body {
            Some(b) => b,
            None if &kind == b"moov" => MAX_MOOV,
            None => return None,
        };
        if &kind == b"moov" {
            if body > MAX_MOOV {
                return None;
            }
            let mut moov = Vec::new();
            r.take(body).read_to_end(&mut moov).ok()?;
            return parse_moov(&moov);
        }
        r.seek(SeekFrom::Current(i64::try_from(body).ok()?)).ok()?;
    }
}

/// Reads a box header: its type and body length (`None`: to the end).
fn box_header<R: Read + ?Sized>(r: &mut R) -> Option<([u8; 4], Option<u64>)> {
    let mut h = [0u8; 8];
    r.read_exact(&mut h).ok()?;
    let size = u64::from(u32::from_be_bytes(h[..4].try_into().ok()?));
    let kind: [u8; 4] = h[4..].try_into().ok()?;
    match size {
        0 => Some((kind, None)),
        1 => {
            let mut l = [0u8; 8];
            r.read_exact(&mut l).ok()?;
            Some((kind, Some(u64::from_be_bytes(l).checked_sub(16)?)))
        }
        s => Some((kind, Some(s.checked_sub(8)?))),
    }
}

/// The child boxes of `b`: (type, body).
fn children(mut b: &[u8]) -> impl Iterator<Item = ([u8; 4], &[u8])> {
    std::iter::from_fn(move || {
        if b.len() < 8 {
            return None;
        }
        let size = u32::from_be_bytes(b[..4].try_into().ok()?) as usize;
        let kind: [u8; 4] = b[4..8].try_into().ok()?;
        let (head, size) = match size {
            0 => (8, b.len()),
            1 => {
                let l = u64::from_be_bytes(b.get(8..16)?.try_into().ok()?);
                (16, usize::try_from(l).ok()?)
            }
            s => (8, s),
        };
        if size < head || size > b.len() {
            return None;
        }
        let body = &b[head..size];
        b = &b[size..];
        Some((kind, body))
    })
}

fn child<'a>(b: &'a [u8], kind: &[u8; 4]) -> Option<&'a [u8]> {
    children(b).find(|(k, _)| k == kind).map(|(_, body)| body)
}

fn be32(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

fn be64(b: &[u8], at: usize) -> Option<u64> {
    Some(u64::from_be_bytes(b.get(at..at + 8)?.try_into().ok()?))
}

/// (timescale, duration) of an `mvhd` or `mdhd` body.
fn header_times(b: &[u8]) -> Option<(u32, u64)> {
    match b.first()? {
        0 => Some((be32(b, 12)?, u64::from(be32(b, 16)?))),
        1 => Some((be32(b, 20)?, be64(b, 24)?)),
        _ => None,
    }
}

fn parse_moov(moov: &[u8]) -> Option<EditList> {
    let (movie_scale, _) = header_times(child(moov, b"mvhd")?)?;
    for (kind, trak) in children(moov) {
        if &kind != b"trak" {
            continue;
        }
        let Some(mdia) = child(trak, b"mdia") else {
            continue;
        };
        let is_audio = child(mdia, b"hdlr").and_then(|h| h.get(8..12)) == Some(b"soun");
        if !is_audio {
            continue;
        }
        let (timescale, duration) = header_times(child(mdia, b"mdhd")?)?;
        let elst = child(child(trak, b"edts")?, b"elst")?;
        let version = *elst.first()?;
        let count = be32(elst, 4)? as usize;
        let entry = if version == 1 { 20 } else { 12 };
        let mut edits = (0..count).map(|i| {
            let at = 8 + i * entry;
            if version == 1 {
                Some((
                    be64(elst, at)?,
                    be64(elst, at + 8)? as i64,
                    be32(elst, at + 16)?,
                ))
            } else {
                Some((
                    u64::from(be32(elst, at)?),
                    i64::from(be32(elst, at + 4)? as i32),
                    be32(elst, at + 8)?,
                ))
            }
        });
        let mut edit = edits.next()??;
        if edit.1 == -1 {
            // A leading empty edit delays the whole track; not a trim.
            edit = edits.next()??;
        }
        if edits.next().is_some() || edit.1 < 0 || edit.2 != 0x0001_0000 {
            return None;
        }
        let (segment, media_time, _) = edit;
        let frames = u128::from(segment) * u128::from(timescale) / u128::from(movie_scale.max(1));
        return Some(EditList {
            timescale,
            delay: media_time as u64,
            frames: frames as u64,
            duration,
        });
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

    #[test]
    fn refuses_a_trim_no_encoder_makes() {
        assert_eq!(parse_itunsmpb("00000000 00000840 7FFFFFFF"), None);
        assert_eq!(parse_itunsmpb("00000000 7FFFFFFF 00000000"), None);
    }

    /// Builds a box.
    fn mp4_box(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut b = ((body.len() + 8) as u32).to_be_bytes().to_vec();
        b.extend(kind);
        b.extend(body);
        b
    }

    /// A minimal MP4: ftyp, a skipped mdat, then moov with one audio track.
    fn mp4(elst: &[u8]) -> Vec<u8> {
        let mut mvhd = vec![0u8; 100];
        mvhd[12..16].copy_from_slice(&1000u32.to_be_bytes());
        let mut mdhd = vec![0u8; 24];
        mdhd[12..16].copy_from_slice(&44_100u32.to_be_bytes());
        mdhd[16..20].copy_from_slice(&46_080u32.to_be_bytes());
        let mut hdlr = vec![0u8; 24];
        hdlr[8..12].copy_from_slice(b"soun");
        let mdia = [mp4_box(b"mdhd", &mdhd), mp4_box(b"hdlr", &hdlr)].concat();
        let trak = [
            mp4_box(b"edts", &mp4_box(b"elst", elst)),
            mp4_box(b"mdia", &mdia),
        ]
        .concat();
        let moov = [mp4_box(b"mvhd", &mvhd), mp4_box(b"trak", &trak)].concat();
        [
            mp4_box(b"ftyp", b"M4A \0\0\0\0"),
            mp4_box(b"mdat", &[7u8; 300]),
            mp4_box(b"moov", &moov),
        ]
        .concat()
    }

    fn elst_v0(entries: &[(u32, i32)]) -> Vec<u8> {
        let mut b = vec![0u8; 4];
        b.extend((entries.len() as u32).to_be_bytes());
        for (seg, t) in entries {
            b.extend(seg.to_be_bytes());
            b.extend(t.to_be_bytes());
            b.extend(0x0001_0000u32.to_be_bytes());
        }
        b
    }

    #[test]
    fn reads_an_edit_list() {
        // One second in a 1000 Hz movie timescale, from media frame 1024.
        let file = mp4(&elst_v0(&[(1000, 1024)]));
        let el = read_edit_list(&mut std::io::Cursor::new(file)).unwrap();
        assert_eq!(
            el,
            EditList {
                timescale: 44_100,
                delay: 1024,
                frames: 44_100,
                duration: 46_080
            }
        );
        assert_eq!(
            el.trim(44_100),
            Trim {
                delay: 1024,
                padding: 956,
                frames: Some(44_100)
            }
        );
        assert_eq!(el.trim(22_050).delay, 512);
    }

    #[test]
    fn skips_a_leading_empty_edit() {
        let file = mp4(&elst_v0(&[(500, -1), (1000, 2112)]));
        let el = read_edit_list(&mut std::io::Cursor::new(file)).unwrap();
        assert_eq!((el.delay, el.frames), (2112, 44_100));
    }

    #[test]
    fn refuses_what_is_not_one_plain_edit() {
        let two = mp4(&elst_v0(&[(500, 0), (500, 30_000)]));
        assert_eq!(read_edit_list(&mut std::io::Cursor::new(two)), None);
        assert_eq!(
            read_edit_list(&mut std::io::Cursor::new(b"fLaC\0\0\0\x22".to_vec())),
            None
        );
    }
}
