//! How long ago the server says something was.

/// Milliseconds from `iso` (`2026-12-08T10:15:00.000Z`) to `date`, a `Date`
/// header. That one has whole seconds, so up to a second is missing.
pub(crate) fn age_ms(date: &str, iso: &str) -> Option<i64> {
    Some(http_date(date)? * 1000 - iso_ms(iso)?)
}

/// `Tue, 08 Dec 2026 10:15:00 GMT`, in seconds since 1970.
fn http_date(text: &str) -> Option<i64> {
    let mut parts = text.split_once(", ")?.1.split(' ');
    let day = parts.next()?.parse().ok()?;
    let months = "JanFebMarAprMayJunJulAugSepOctNovDec";
    let name = parts.next().filter(|name| name.len() == 3)?;
    let month = months.find(name).filter(|at| at % 3 == 0)? as i64 / 3 + 1;
    let year = parts.next()?.parse().ok()?;
    let time = time(parts.next()?)?;
    (parts.next()? == "GMT").then(|| days(year, month, day) * 86_400 + time)
}

fn iso_ms(text: &str) -> Option<i64> {
    let (date, clock) = text.strip_suffix('Z')?.split_once('T')?;
    let mut date = date.split('-').map(|part| part.parse().ok());
    let days = days(date.next()??, date.next()??, date.next()??);
    let (clock, ms) = clock.split_once('.')?;
    let ms: i64 = ms.parse().ok().filter(|_| ms.len() == 3)?;
    Some((days * 86_400 + time(clock)?) * 1000 + ms)
}

fn time(text: &str) -> Option<i64> {
    let mut parts = text.split(':').map(|part| part.parse::<i64>().ok());
    Some(parts.next()?? * 3600 + parts.next()?? * 60 + parts.next()??)
}

/// Days since 1970 (Howard Hinnant's days_from_civil).
fn days(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let of_era = year.rem_euclid(400) * 365 + year.rem_euclid(400) / 4 - year.rem_euclid(400) / 100;
    year.div_euclid(400) * 146_097 + of_era + of_year - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ages() {
        assert_eq!(
            http_date("Sun, 06 Nov 1994 08:49:37 GMT"),
            Some(784_111_777)
        );
        assert_eq!(iso_ms("2000-02-29T00:00:00.000Z"), Some(951_782_400_000));
        let age = |date, iso| age_ms(date, iso);
        let new_year = "Fri, 01 Jan 2027 00:00:01 GMT";
        assert_eq!(age(new_year, "2026-12-31T23:59:59.042Z"), Some(1958));
        assert_eq!(age(new_year, "2027-01-01T00:00:01.500Z"), Some(-500));
        for (date, iso) in [
            ("", "2026-12-31T23:59:59.042Z"),
            ("Fri, 01 anF 2027 00:00:01 GMT", "2026-12-31T23:59:59.042Z"),
            (new_year, "x"),
            (new_year, "2026-12-31"),
        ] {
            assert_eq!(age(date, iso), None, "{date} {iso}");
        }
    }
}
