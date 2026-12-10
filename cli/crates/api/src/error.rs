//! What can go wrong in a call.

use std::fmt;

pub type Result<T, E = ApiError> = std::result::Result<T, E>;

/// A failed call. No variant holds a request header or a raw response body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApiError {
    /// tagave's 401: not signed in, or this terminal was signed out.
    Unauthorized,
    /// The server has no player module.
    NoPlayer,
    /// The queue changed since the revision sent, or another device plays it.
    Conflict,
    /// The device a command or handoff names is not online.
    DeviceOffline,
    /// A handoff where none of the tracks is in the library.
    NotInLibrary,
    /// tagave answered 502: its player server failed or did not answer.
    PlayerServer(String),
    /// Cloudflare Access sent its login page: an Access service token is needed.
    AccessLogin,
    /// Cloudflare Access refused the request. The tagave session may be fine.
    AccessDenied,
    /// A redirect that is not followed: to another origin, or on a server
    /// address that is not https.
    Redirect,
    /// The server has no device-code sign-in.
    ServerTooOld,
    /// The stored token or Access token cannot be sent as a header.
    BadCredentials,
    /// Any other answer: its status, and the server's own line about it.
    Http(u16, String),
    /// No connection was made, so the server did not get the request.
    Connect(String),
    /// No answer, or only part of one. The server may have got the request.
    Net(String),
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unauthorized => f.write_str("Not signed in"),
            Self::NoPlayer => f.write_str("The player is not installed on this server"),
            Self::Conflict => f.write_str("The queue changed on another device"),
            Self::DeviceOffline => f.write_str("That device is not online"),
            Self::NotInLibrary => f.write_str("None of these tracks is in the library"),
            Self::PlayerServer(detail) => write!(f, "The player server failed: {detail}"),
            Self::AccessLogin => f.write_str(
                "This server is behind Cloudflare Access: tagave login --access-client-id",
            ),
            Self::AccessDenied => f.write_str("Cloudflare Access refused the request"),
            Self::Redirect => f.write_str("The server redirects to another address"),
            Self::ServerTooOld => {
                f.write_str("This server is older than the CLI needs; update tagave")
            }
            Self::BadCredentials => {
                f.write_str("The stored credentials are damaged; sign in again")
            }
            Self::Http(status, detail) if detail.is_empty() => {
                write!(f, "The server answered {status}")
            }
            Self::Http(status, detail) => write!(f, "The server answered {status}: {detail}"),
            Self::Connect(detail) | Self::Net(detail) => {
                write!(f, "The server did not answer: {detail}")
            }
        }
    }
}

impl std::error::Error for ApiError {}
