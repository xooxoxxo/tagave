//! Cloudflare Access in front of a server: its two request headers, and its
//! own answers told apart from tagave's.

use reqwest::header::{HeaderMap, HeaderName, LOCATION};
use reqwest::{StatusCode, Url};

pub(crate) const CLIENT_ID: HeaderName = HeaderName::from_static("cf-access-client-id");
pub(crate) const CLIENT_SECRET: HeaderName = HeaderName::from_static("cf-access-client-secret");

/// Access' login pages live on `<team>.cloudflareaccess.com`.
pub(crate) fn is_login(to: &Url) -> bool {
    to.host_str().is_some_and(|host| {
        host == "cloudflareaccess.com" || host.ends_with(".cloudflareaccess.com")
    })
}

/// Access refused the request itself. It answers 403, or 401 when its
/// application is set to; taken for tagave's 401, that would look like a
/// signed-out terminal.
pub(crate) fn is_denial(status: StatusCode, headers: &HeaderMap) -> bool {
    matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN)
        && (headers
            .keys()
            .any(|name| name.as_str().starts_with("cf-access-"))
            || location(headers)
                .and_then(|to| to.parse().ok())
                .is_some_and(|to| is_login(&to)))
}

pub(crate) fn location(headers: &HeaderMap) -> Option<&str> {
    headers.get(LOCATION)?.to_str().ok()
}
