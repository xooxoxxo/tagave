//! Server errors as the socket shows them.

use tagave_api::{ApiError, CredsError};
use tagave_proto::{ErrorBody, ErrorCode};

/// Why there are no credentials to sign in with.
pub fn creds(err: &CredsError) -> ErrorBody {
    match err {
        CredsError::Locked => ErrorBody::new(
            ErrorCode::KeychainLocked,
            "Keychain locked: unlock it, then tagave login",
        ),
        err => ErrorBody::new(ErrorCode::NotSignedIn, err.to_string()),
    }
}

pub fn body(err: &ApiError) -> ErrorBody {
    let code = match err {
        ApiError::Unauthorized => ErrorCode::NotSignedIn,
        ApiError::NoPlayer => ErrorCode::NoPlayer,
        ApiError::DeviceOffline => ErrorCode::DeviceOffline,
        ApiError::NotInLibrary | ApiError::Http(404, _) => ErrorCode::NotFound,
        ApiError::Conflict => ErrorCode::Busy,
        _ => ErrorCode::Server,
    };
    let message = match err {
        // not an answer: the cache folder failed (see `cache::disk`)
        ApiError::Http(0, why) => why.clone(),
        _ => err.to_string(),
    };
    ErrorBody::new(code, message)
}

/// The connection to the server is no use until something changes.
pub(crate) fn is_final(err: &ApiError) -> bool {
    match err {
        // a proxy's: asking again and again can get an address banned
        ApiError::Http(401, _) => true,
        ApiError::Http(403 | 404, detail) => !detail.is_empty(),
        ApiError::Unauthorized
        | ApiError::NoPlayer
        | ApiError::AccessLogin
        | ApiError::AccessDenied
        | ApiError::Redirect
        | ApiError::ServerTooOld
        | ApiError::BadCredentials => true,
        _ => false,
    }
}

/// The server or the network is away for now. A 403 or 404 without tagave's
/// own words is a proxy that cannot reach it.
pub(crate) fn is_away(err: &ApiError) -> bool {
    match err {
        ApiError::Connect(_) | ApiError::Net(_) | ApiError::PlayerServer(_) => true,
        ApiError::Http(403 | 404, detail) => detail.is_empty(),
        ApiError::Http(status, _) => matches!(status, 408 | 429 | 500..),
        _ => false,
    }
}

/// What to do about a failed audio request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Verdict {
    /// It may work in a moment.
    Retry,
    /// This track cannot be played; another may.
    Track,
    /// No track will play until something changes: stop and say so.
    Stop,
}

pub(crate) fn verdict(err: &ApiError) -> Verdict {
    match err {
        // tagave's text for a song the person's player account cannot see
        ApiError::PlayerServer(detail) if detail.contains("could not find this track") => {
            Verdict::Track
        }
        ApiError::Connect(_)
        | ApiError::Net(_)
        | ApiError::PlayerServer(_)
        | ApiError::Http(429 | 500..=599, _) => Verdict::Retry,
        ApiError::Http(404 | 409 | 410 | 416, _) => Verdict::Track,
        _ => Verdict::Stop,
    }
}
