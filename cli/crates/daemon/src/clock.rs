//! The daemon's clock. Tests move it forward by hand.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[derive(Clone, Debug)]
pub struct Clock {
    start: Instant,
    skipped_ms: Arc<AtomicU64>,
    slept_ms: Arc<AtomicU64>,
}

impl Default for Clock {
    fn default() -> Self {
        Self {
            start: Instant::now(),
            skipped_ms: Arc::default(),
            slept_ms: Arc::default(),
        }
    }
}

impl Clock {
    /// Time since the clock was made.
    pub fn now(&self) -> Duration {
        self.start.elapsed() + Duration::from_millis(self.skipped_ms.load(Ordering::Acquire))
    }

    /// The same, for lengths of time: it also counts while the machine sleeps.
    pub(crate) fn with_sleep(&self) -> Duration {
        self.asleep() + self.now()
    }

    /// How long the machine has slept, counted from an arbitrary point. Only
    /// a jump between two looks means something.
    pub(crate) fn asleep(&self) -> Duration {
        #[cfg(target_os = "macos")]
        let clock = libc::CLOCK_MONOTONIC;
        #[cfg(not(target_os = "macos"))]
        let clock = libc::CLOCK_BOOTTIME;
        let mut now = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        // SAFETY: `now` is a timespec to write to
        if unsafe { libc::clock_gettime(clock, &mut now) } != 0 {
            return Duration::ZERO;
        }
        let now = Duration::new(now.tv_sec as u64, now.tv_nsec as u32);
        let slept = Duration::from_millis(self.slept_ms.load(Ordering::Acquire));
        now.saturating_sub(self.start.elapsed()) + slept
    }

    /// As if the machine had slept.
    pub fn sleep(&self, time: Duration) {
        self.slept_ms
            .fetch_add(time.as_millis() as u64, Ordering::AcqRel);
    }

    /// Moves the clock and its clones forward.
    pub fn advance(&self, by: Duration) {
        self.skipped_ms
            .fetch_add(by.as_millis() as u64, Ordering::AcqRel);
    }
}

/// `2026-12-07T21:25:17.042Z`, for a time since 1970.
pub(crate) fn iso(unix_ms: i64) -> String {
    let (days, ms) = (
        unix_ms.div_euclid(86_400_000),
        unix_ms.rem_euclid(86_400_000),
    );
    // Howard Hinnant's civil_from_days: years start in March
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let (h, m, s) = (ms / 3_600_000, ms / 60_000 % 60, ms / 1000 % 60);
    let ms = ms % 1000;
    format!("{year:04}-{month:02}-{day:02}T{h:02}:{m:02}:{s:02}.{ms:03}Z")
}

pub(crate) fn unix_ms() -> i64 {
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    now.map_or(0, |now| now.as_millis() as i64)
}

#[cfg(test)]
mod tests {
    use super::iso;

    #[test]
    fn times_as_the_server_reads_them() {
        assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso(951_782_400_000), "2000-02-29T00:00:00.000Z");
        assert_eq!(iso(1_798_761_599_042), "2026-12-31T23:59:59.042Z");
    }
}
