//! Steering the music, and `now`.

use tagave::out::{self, Failure};
use tagave_proto::{
    Command, Empty, MAX_SEEK_MS, SeekArgs, SeekTo, Status, TargetArgs, VolTo, VolumeArgs,
};

fn steer(command: &Command) -> Result<(), Failure> {
    super::call(command)?;
    Ok(())
}

pub fn pause(on: Option<String>) -> Result<(), Failure> {
    steer(&Command::Pause(TargetArgs { on }))
}

pub fn toggle(on: Option<String>) -> Result<(), Failure> {
    steer(&Command::Toggle(TargetArgs { on }))
}

pub fn stop(on: Option<String>) -> Result<(), Failure> {
    steer(&Command::Stop(TargetArgs { on }))
}

pub fn next(on: Option<String>) -> Result<(), Failure> {
    steer(&Command::Next(TargetArgs { on }))
}

pub fn previous(on: Option<String>) -> Result<(), Failure> {
    steer(&Command::Previous(TargetArgs { on }))
}

pub fn seek(to: SeekTo, on: Option<String>) -> Result<(), Failure> {
    steer(&Command::Seek(SeekArgs { to, on }))
}

pub fn volume(to: VolTo, on: Option<String>) -> Result<(), Failure> {
    steer(&Command::Volume(VolumeArgs { to, on }))
}

pub fn now(json: bool) -> Result<(), Failure> {
    super::show(&Command::Status(Empty {}), json, |status: Status| {
        vec![out::now(&status)]
    })
}

/// `90`, `1:30` or `1:02:30`; from where it is now with `+` or `-`.
pub fn seek_to(text: &str) -> Result<SeekTo, &'static str> {
    let (sign, time) = signed(text);
    let ms = milliseconds(time).ok_or("1:30, +10 or -10")?;
    Ok(match sign {
        None => SeekTo::Abs(ms.into()),
        Some(sign) => SeekTo::Rel(i64::from(sign) * i64::from(ms)),
    })
}

/// `70`, `+5` or `-5`.
pub fn vol_to(text: &str) -> Result<VolTo, &'static str> {
    let (sign, number) = signed(text);
    let percent = whole(number).filter(|percent| *percent <= 100);
    let percent = percent.ok_or("0 to 100, +5 or -5")?;
    Ok(match sign {
        None => VolTo::Abs(percent as u8),
        Some(sign) => VolTo::Rel(sign * percent as i8),
    })
}

fn signed(text: &str) -> (Option<i8>, &str) {
    if let Some(rest) = text.strip_prefix('+') {
        (Some(1), rest)
    } else if let Some(rest) = text.strip_prefix('-') {
        (Some(-1), rest)
    } else {
        (None, text)
    }
}

/// Digits only: `parse` would take a second sign.
fn whole(text: &str) -> Option<u32> {
    let digits = text.bytes().all(|b| b.is_ascii_digit());
    text.parse().ok().filter(|_| digits)
}

/// At most a day, which is the server's limit.
fn milliseconds(time: &str) -> Option<u32> {
    let parts: Vec<_> = time.split(':').map(whole).collect::<Option<_>>()?;
    if parts.len() > 3 || parts[1..].iter().any(|part| *part > 59) {
        return None;
    }
    let seconds = parts
        .iter()
        .try_fold(0u32, |sum, part| sum.checked_mul(60)?.checked_add(*part))?;
    seconds.checked_mul(1000).filter(|ms| *ms <= MAX_SEEK_MS)
}
