//! What `on` and `to` can call a device.

use tagave_proto::{DeviceView as DeviceRow, ErrorBody, ErrorCode};

/// An id, a number in the list, `here`, or a loose name.
pub(crate) fn find<'a>(rows: &'a [DeviceRow], name: &str) -> Result<&'a DeviceRow, ErrorBody> {
    let name = name.trim();
    let number = name.parse().ok();
    let exact = rows
        .iter()
        .find(|row| row.id == name)
        .or_else(|| rows.iter().find(|row| Some(row.n) == number))
        .or_else(|| {
            let here = name.eq_ignore_ascii_case("here");
            rows.iter().find(|row| here && row.here)
        });
    if let Some(row) = exact {
        return Ok(row);
    }
    let words = |text: &str| {
        let text = text.to_lowercase();
        let words = text.split(|c: char| !c.is_alphanumeric());
        let words: Vec<_> = words.filter(|word| !word.is_empty()).collect();
        words.join(" ")
    };
    let wanted = words(name);
    // the same, its start, the start of a word, anywhere
    let tier = |row: &DeviceRow| {
        let name = words(&row.name);
        let inside = format!(" {wanted}");
        let tiers = [
            name == wanted,
            name.starts_with(&wanted),
            name.contains(&inside),
            name.contains(&wanted),
        ];
        tiers.iter().position(|fits| *fits)
    };
    let best = rows.iter().filter_map(tier).min();
    let Some(best) = best.filter(|_| !wanted.is_empty()) else {
        let message = format!("No such device: {name}");
        return Err(ErrorBody::new(ErrorCode::NotFound, message));
    };
    let fits: Vec<_> = rows.iter().filter(|row| tier(row) == Some(best)).collect();
    let online: Vec<_> = fits.iter().copied().filter(|row| row.online).collect();
    match (&fits[..], &online[..]) {
        ([one], _) | (_, [one]) => Ok(one),
        _ => {
            let names: Vec<_> = fits.iter().map(|row| row.name.as_str()).collect();
            let message = format!("{name}: {}", names.join(", "));
            Err(ErrorBody::new(ErrorCode::Ambiguous, message))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn devices_go_by_id_number_here_and_loose_name() {
        let names = [
            ("desk-0001", "Desk", true),
            ("kitchen-1", "Kitchen Mac", true),
            ("phone-001", "Chrome on Phone", true),
            ("2", "here", false),
            ("old-phone", "Old phone", false),
            ("studio-01", "Studio A", true),
            ("studio-02", "Studio B", true),
        ];
        let row = |(n, (id, name, online)): (u32, &(&str, &str, bool))| DeviceRow {
            n,
            id: (*id).into(),
            name: (*name).into(),
            online: *online,
            playing: false,
            blocked: false,
            here: *id == "desk-0001",
        };
        let rows: Vec<_> = (1..).zip(&names).map(row).collect();
        let id = |name| find(&rows, name).map(|row| row.id.as_str());
        for (name, wanted) in [
            ("kitchen-1", "kitchen-1"),
            // an id before a number, and `here` before a name
            ("2", "2"),
            ("3", "phone-001"),
            ("HERE", "desk-0001"),
            ("kit", "kitchen-1"),
            ("kitchen mac", "kitchen-1"),
            // the one that is online
            ("phone", "phone-001"),
            ("old", "old-phone"),
            ("studio b", "studio-02"),
        ] {
            assert_eq!(id(name), Ok(wanted), "{name}");
        }
        for (name, code) in [
            ("studio", ErrorCode::Ambiguous),
            ("garage", ErrorCode::NotFound),
            ("99", ErrorCode::NotFound),
            ("-", ErrorCode::NotFound),
        ] {
            let err = id(name).unwrap_err();
            assert_eq!((err.code, err.choices.len()), (code, 0), "{name}");
        }
    }
}
